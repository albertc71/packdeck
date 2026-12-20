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

  // Installed skills
  writeSkill(path.join(claude, "skills", "shared-skill"), "shared-skill", "User-level shared skill description");
  writeSkill(path.join(claude, "skills", "disabled-skill"), "disabled-skill", "Should not count when disabled");
  writeFile(path.join(claude, "settings.json"), JSON.stringify({
    skillOverrides: { "disabled-skill": "off" },
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "echo guard-hook" }] },
      ],
    },
  }, null, 2));
  writeFile(path.join(claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews code diffs carefully\nmodel: sonnet\n---\n\nReview changes.\n");

  // Shared user skill in ~/.agents/skills
  writeSkill(path.join(agents, "skills", "agent-shared"), "agent-shared", "Shared across agents");

  // Library pack with skill + slash command + approved remote MCP + unapproved remote MCP + refused MCP
  const packAlpha = path.join(tmp, "pack-alpha");
  writeFile(path.join(packAlpha, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack-alpha", version: "1.0.0" }));
  writeSkill(path.join(packAlpha, "skills", "alpha-skill"), "alpha-skill", "Alpha pack skill description for context estimation");
  writeSkill(path.join(packAlpha, "skills", "overlap-skill"), "overlap-skill", "Shared overlap skill from alpha");
  writeFile(path.join(packAlpha, "commands", "deploy-check.md"), "---\ndescription: Run read-only deploy checklist\n---\n\nCheck deployment readiness.\n");
  writeFile(path.join(packAlpha, ".mcp.json"), JSON.stringify({
    mcpServers: {
      "approved-mcp": {
        type: "http",
        url: "https://mcp.example.test/api?token=SUPER_SECRET_QUERY_TOKEN",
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

  // Second library pack sharing "overlap-skill" with alpha
  const packBeta = path.join(tmp, "pack-beta");
  writeSkill(path.join(packBeta, "skills", "overlap-skill"), "overlap-skill", "Shared overlap skill from beta");
  writeSkill(path.join(packBeta, "skills", "beta-only"), "beta-only", "Only in beta profile");

  // Workspace with all 5 repo-local override folders
  writeSkill(path.join(workspace, ".claude", "skills", "shared-skill"), "shared-skill", "Workspace Claude override wins over user skill");
  writeFile(path.join(workspace, ".claude", "commands", "ws-cmd.md"), "---\ndescription: Workspace slash command\n---\n\nRun workspace helper.\n");
  writeFile(path.join(workspace, ".claude", "agents", "ws-agent.md"), "---\nname: ws-agent\ndescription: Workspace subagent override\n---\n\nHelp in repo.\n");
  writeFile(path.join(workspace, ".claude", "mcp.json"), JSON.stringify({
    mcpServers: {
      "ws-mcp": {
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

  // Approve only approved-mcp via exact hash from packParts
  const alphaPack = loadPacks(packdeck).find((p) => p.id === addedAlpha.id)!;
  const alphaParts = packParts(packFilesRoot(packdeck, alphaPack.id), alphaPack);
  const approvedServer = alphaParts.flatMap((g) => g.servers).find((s) => s.key === "approved-mcp")!;
  saveApprovals(packdeck, [{
    id: approvedServer.id,
    packId: alphaPack.id,
    kind: "server",
    config: approvedServer.config,
    key: approvedServer.key,
    hash: approvedServer.hash,
    command: approvedServer.command,
    at: new Date().toISOString(),
  }]);

  // Profiles: Alpha (on), Beta (on, shares overlap-skill), Gamma (off, contains beta-only via packBeta)
  engine.createProfile("Alpha");
  engine.addToProfile("Alpha", addedAlpha.id);
  engine.createProfile("Beta");
  engine.addToProfile("Beta", addedBeta.id);
  engine.createProfile("Gamma");
  engine.addToProfile("Gamma", addedBeta.id, "beta-only");
  // Turn Alpha and Beta on directly in profiles.json without needing full marketplace side-effects for this read-only unit test
  const profilesPath = path.join(packdeck, "profiles.json");
  const profiles = JSON.parse(fs.readFileSync(profilesPath, "utf8")) as Array<{ name: string; on: boolean; members: unknown[] }>;
  for (const p of profiles) p.on = p.name === "Alpha" || p.name === "Beta";
  fs.writeFileSync(profilesPath, JSON.stringify(profiles, null, 2) + "\n", "utf8");

  return { tmp, packdeck, homes, workspace, engine, addedAlpha, addedBeta };
}

test("loadout reports active items, shadows, redacts secrets, computes profile deltas, and never writes", (t) => {
  const { tmp, packdeck, homes, workspace, engine } = makeFixture(t);
  const before = treeDigest(tmp);

  const report = computeLoadout(homes, packdeck, {
    workspaceDir: workspace,
    pendingReloads: ["Claude Code"],
  });

  // Strictly read-only: entire temp tree (workspace, user homes, packdeck home) unchanged byte-for-byte
  assert.equal(treeDigest(tmp), before, "computeLoadout must never modify any file");
  assert.equal(report.readOnly, true);

  // All 5 repo-local override folders detected
  assert.deepEqual(
    report.workspace?.detectedDirs,
    [".claude", ".agents", ".cursor", ".github/skills", ".opencode"],
  );

  const claude = report.agents.find((a) => a.harness === "claude")!;
  assert.equal(claude.folderFound, true);
  assert.equal(claude.reloadStatus, "pending");

  // Secret redaction check across entire JSON and formatted text
  const rawJson = JSON.stringify(report);
  const formatted = formatLoadoutText(report);
  for (const secret of ["SUPER_SECRET_QUERY_TOKEN", "SUPER_SECRET_HEADER", "SUPER_SECRET_WS_ENV"]) {
    assert.ok(!rawJson.includes(secret), `JSON report must redact ${secret}`);
    assert.ok(!formatted.includes(secret), `Formatted text must redact ${secret}`);
  }

  // Workspace override shadows user installed shared-skill
  const sharedEntries = claude.entries.filter((e) => e.kind === "skill" && e.name === "shared-skill");
  assert.equal(sharedEntries.length, 2);
  const sharedWinner = sharedEntries.find((e) => e.resolution === "active")!;
  const sharedShadowed = sharedEntries.find((e) => e.resolution === "shadowed")!;
  assert.equal(sharedWinner.scope, "workspace");
  assert.equal(sharedShadowed.scope, "installed");
  assert.equal(sharedShadowed.winnerId, sharedWinner.id);

  // Disabled skill excluded from active totals
  const disabled = claude.entries.find((e) => e.kind === "skill" && e.name === "disabled-skill")!;
  assert.equal(disabled.resolution, "disabled");
  assert.equal(disabled.activeOnSession, false);

  // Managed MCP servers: approved active, pending needs-approval, refused refused
  const approvedMcp = claude.entries.find((e) => e.kind === "mcp" && e.name === "approved-mcp")!;
  const pendingMcp = claude.entries.find((e) => e.kind === "mcp" && e.name === "pending-mcp")!;
  const refusedMcp = claude.entries.find((e) => e.kind === "mcp" && e.name === "refused-mcp")!;
  assert.equal(approvedMcp.resolution, "active");
  assert.equal(pendingMcp.resolution, "needs-approval");
  assert.equal(pendingMcp.activeOnSession, false);
  assert.equal(refusedMcp.resolution, "refused");
  assert.equal(refusedMcp.activeOnSession, false);

  // Managed slash command + workspace slash command + hook + subagent all present
  assert.ok(claude.entries.some((e) => e.kind === "command" && e.name === "deploy-check" && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "command" && e.name === "ws-cmd" && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "hook" && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "agent" && e.name === "reviewer" && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "agent" && e.name === "ws-agent" && e.resolution === "active"));
  assert.ok(claude.entries.some((e) => e.kind === "mcp" && e.name === "ws-mcp" && e.resolution === "active"));

  // Grok Build reads .cursor overrides; Copilot reads .github/skills; OpenCode reads .opencode
  const grok = report.agents.find((a) => a.harness === "grok")!;
  assert.ok(grok.workspaceDirsRead.includes(".cursor"));
  assert.ok(grok.entries.some((e) => e.kind === "skill" && e.name === "repo-cursor-skill" && e.resolution === "active"));
  const copilot = report.agents.find((a) => a.harness === "copilot")!;
  assert.ok(copilot.workspaceDirsRead.includes(".github/skills"));
  assert.ok(copilot.entries.some((e) => e.kind === "skill" && e.name === "repo-copilot-skill" && e.resolution === "active"));
  const opencode = report.agents.find((a) => a.harness === "opencode")!;
  assert.ok(opencode.workspaceDirsRead.includes(".opencode"));
  assert.ok(opencode.entries.some((e) => e.kind === "skill" && e.name === "repo-opencode-skill" && e.resolution === "active"));

  // Totals sum exactly over activeOnSession entries
  const activeBytes = claude.entries.filter((e) => e.activeOnSession).reduce((s, e) => s + e.descriptionBytes, 0);
  const activeTokens = claude.entries.filter((e) => e.activeOnSession).reduce((s, e) => s + e.descriptionTokens, 0);
  assert.equal(claude.totals.descriptionBytes, activeBytes);
  assert.equal(claude.totals.descriptionTokens, activeTokens);

  // Two active profiles sharing overlap-skill: duplicate flagged on one copy, turning Beta off removes beta-only
  const betaImpact = claude.profileImpacts.find((p) => p.name === "Beta")!;
  assert.equal(betaImpact.currentlyOn, true);
  assert.ok(betaImpact.removedItems >= 1, "turning Beta off removes beta-only");
  assert.ok(betaImpact.deltaDescriptionTokens < 0);

  // Turning inactive Gamma on adds duplicate for beta-only (already active via Beta) so net active cost increases by same-rank duplicate
  const gammaImpact = claude.profileImpacts.find((p) => p.name === "Gamma")!;
  assert.equal(gammaImpact.currentlyOn, false);
  assert.equal(gammaImpact.addedItems, 1);

  // IPC handler parity
  const requests = createPanelRequests(engine);
  const ipcReport = requests["packdeck.loadout"]({ workspaceDir: workspace });
  assert.equal(ipcReport.summary.totalLoadedItems, report.summary.totalLoadedItems);
  assert.equal(ipcReport.summary.totalDescriptionBytes, report.summary.totalDescriptionBytes);
  assert.equal(treeDigest(tmp), before, "packdeck.loadout IPC must never modify any file");
});

test("loadout handles missing workspace path and matches CLI JSON output", (t) => {
  const { tmp, packdeck, homes, workspace } = makeFixture(t);
  const before = treeDigest(tmp);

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
    ["--experimental-strip-types", path.join(root, "src", "cli.ts"), "loadout", "--workspace", workspace, "--json"],
    { env: cliEnv, encoding: "utf8" },
  );
  const cliReport = JSON.parse(jsonOut) as ReturnType<typeof computeLoadout>;
  const direct = computeLoadout(homes, packdeck, { workspaceDir: workspace });
  assert.equal(cliReport.readOnly, true);
  assert.deepEqual(cliReport.summary, direct.summary);
  assert.deepEqual(cliReport.workspace?.detectedDirs, direct.workspace?.detectedDirs);

  const textOut = execFileSync(
    process.execPath,
    ["--experimental-strip-types", path.join(root, "src", "cli.ts"), "loadout", "--workspace", workspace, "--agent", "claude"],
    { env: cliEnv, encoding: "utf8" },
  );
  assert.match(textOut, /Claude Code/);
  assert.match(textOut, /Workspace:/);
  assert.equal(treeDigest(tmp), before, "CLI loadout must never modify any file");
  assert.equal(estimateTokens(0), 0);
  assert.equal(estimateTokens(1), 1);
  assert.equal(estimateTokens(4), 1);
  assert.equal(estimateTokens(5), 2);
});
