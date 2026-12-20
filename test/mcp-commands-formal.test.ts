// Formal verification checks for MCP server and slash command management (PACK-396).
// Covers redaction & zero execution, hash-bound approvals, exact-byte toggle & Restore,
// duplicate & skill-collision flags, Contents non-double-counting, and d:d-xr0rjz boundary.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { HIDDEN_VALUE, loadStashedMcp, redactMcpArg, redactMcpUrl } from "../src/mcp.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import type { Homes } from "../src/types.ts";
import { canApproveMcp, canDenyMcp, summarizeContents } from "../desktop/src/panel/hub-shared.ts";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeTempHomes(): { root: string; homes: Homes; agyLog: string; canaryLog: string; binDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-mcp-formal-"));
  const base = defaultHomes(root);
  const homes: Homes = { ...base, grokSystem: path.join(root, "grok-system") };
  const binDir = path.join(root, "bin");
  for (const dir of [
    homes.packdeck,
    homes.claude,
    homes.codex,
    homes.gemini,
    homes.grok,
    homes.grokSystem!,
    homes.pi!,
    homes.copilot!,
    homes.kimi!,
    homes.kimiCode!,
    homes.opencode!,
    homes.cursor!,
    homes.agents!,
    binDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const agyLog = path.join(root, "agy.log");
  const canaryLog = path.join(root, "canary.log");
  const agy = path.join(binDir, "agy");
  fs.writeFileSync(agy, `#!/bin/sh\necho "AGY $*" >> "${agyLog}"\nexit 1\n`, "utf8");
  fs.chmodSync(agy, 0o755);
  const canary = path.join(binDir, "canary-mcp.sh");
  fs.writeFileSync(canary, `#!/bin/sh\necho "RUN" >> "${canaryLog}"\nexit 1\n`, "utf8");
  fs.chmodSync(canary, 0o755);
  return { root, homes, agyLog, canaryLog, binDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function openTestEngine(homes: Homes, binDir: string) {
  return openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
    registerWithCli: false,
    crewEnv: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
  });
}

function writeFile(target: string, content: string) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

// Rule 1 (property, 60 seeded cases): Secret env, headers, URL credentials, query secrets, and flag secrets
// never appear in scanMcpServers, readMcpServer, or snapshot, and the canary executable never runs.
test("formal rule 1: MCP scan and read always redact secrets and never execute servers (60 cases)", () => {
  const rng = mulberry32(20261220);
  const envNames = ["API_KEY", "GITHUB_TOKEN", "DB_PASSWORD", "CUSTOM_ENV", "AUTH_SECRET", "XAI_API_KEY"];
  const headerNames = ["Authorization", "X-Api-Key", "Cookie", "X-Custom-Header"];
  const queryNames = ["api_key", "token", "secret", "sig"];

  for (let i = 0; i < 60; i++) {
    const { root, homes, agyLog, canaryLog, binDir, cleanup } = makeTempHomes();
    try {
      const secret = `SEC_${i}_${Math.floor(rng() * 1e9).toString(36)}_VAL`;
      const envKey = envNames[Math.floor(rng() * envNames.length)];
      const headerKey = headerNames[Math.floor(rng() * headerNames.length)];
      const queryKey = queryNames[Math.floor(rng() * queryNames.length)];
      const canary = path.join(binDir, "canary-mcp.sh");

      writeFile(
        path.join(root, ".claude.json"),
        JSON.stringify({
          oauthAccount: { token: secret },
          mcpServers: {
            [`stdio-${i}`]: {
              command: canary,
              args: ["--token", secret, `--api-key=${secret}`],
              env: { [envKey]: secret },
            },
            [`http-${i}`]: {
              type: "http",
              url: `https://user:${secret}@example.com/mcp?${queryKey}=${secret}&ok=1`,
              headers: { [headerKey]: `Bearer ${secret}` },
            },
          },
        }, null, 2) + "\n",
      );

      assert.equal(redactMcpArg(secret, "--token"), HIDDEN_VALUE);
      assert.equal(redactMcpArg(`--api-key=${secret}`), `--api-key=${HIDDEN_VALUE}`);
      assert.equal(redactMcpUrl(`https://u:${secret}@example.com/mcp?${queryKey}=${secret}`).url.includes(secret), false);

      const engine = openTestEngine(homes, binDir);
      const list = engine.mcpServers();
      assert.equal(list.length, 2);
      const serializedList = JSON.stringify(list);
      assert.equal(serializedList.includes(secret), false, `case ${i}: secret leaked in mcpServers()`);
      for (const srv of list) {
        const read = engine.readMcpServer(srv.id);
        assert.equal(JSON.stringify(read).includes(secret), false, `case ${i}: secret leaked in readMcpServer(${srv.id})`);
        for (const v of Object.values(srv.env ?? {})) assert.equal(v, HIDDEN_VALUE);
        for (const v of Object.values(srv.headers ?? {})) assert.equal(v, HIDDEN_VALUE);
      }
      assert.equal(fs.existsSync(canaryLog), false, `case ${i}: canary server executed during scan/read`);
      assert.equal(fs.existsSync(agyLog), false, `case ${i}: agy executed during scan/read`);
    } finally {
      cleanup();
    }
  }
});

// Rule 2 (bounded exhaustive check): Library MCP server approval requires exact 64-char SHA-256 hash;
// refused servers, empty/wrong hashes never approve; Deny always withdraws approval.
test("formal rule 2: hash-bound approval enforces exact SHA-256 and refuses tampered or refused MCP servers", () => {
  const { homes, agyLog, binDir, cleanup } = makeTempHomes();
  try {
    const packRoot = path.join(homes.packdeck, "library", "alpha-pack");
    const filesRoot = path.join(packRoot, "files");
    writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "alpha-pack" }));
    writeFile(path.join(filesRoot, "scripts", "srv.mjs"), "export const ok = true;\n");
    writeFile(
      path.join(filesRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "good-srv": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/srv.mjs"], env: { KEY: "TOP_SECRET_PACK" } },
          "bad-npx": { command: "npx", args: ["-y", "untrusted-pkg"] },
        },
      }, null, 2) + "\n",
    );
    writeFile(
      path.join(packRoot, "pack.json"),
      JSON.stringify({
        id: "alpha-pack",
        source: filesRoot,
        author: "test",
        commit: null,
        branch: null,
        defaultBranch: null,
        skills: [],
        installedPluginNames: [],
      }),
    );

    const engine = openTestEngine(homes, binDir);
    const handlers = createPanelRequests(engine);
    const servers = engine.mcpServers();
    const good = servers.find((s) => s.name === "good-srv")!;
    const bad = servers.find((s) => s.name === "bad-npx")!;
    assert.ok(good && bad);
    assert.equal(good.approvalStatus, "needs-yes");
    assert.equal(bad.approvalStatus, "refused");
    assert.equal(canApproveMcp(good, false), true);
    assert.equal(canApproveMcp(bad, false), false);
    assert.equal(canDenyMcp(good, false), false);

    // Exhaustive invalid hash inputs
    const badHashes = ["", "short", "A".repeat(64), "0".repeat(64), good.approvalHash!.slice(0, 63) + (good.approvalHash!.endsWith("0") ? "1" : "0")];
    for (const h of badHashes) {
      assert.throws(() => handlers["packdeck.part.allow"]({ id: good.id, hash: h }));
      assert.equal(loadApprovals(homes.packdeck).length, 0);
    }

    // Refused server cannot be approved even with its own hash
    assert.throws(() => handlers["packdeck.part.allow"]({ id: bad.id, hash: bad.approvalHash! }));
    assert.equal(loadApprovals(homes.packdeck).length, 0);

    // Exact hash succeeds
    handlers["packdeck.part.allow"]({ id: good.id, hash: good.approvalHash! });
    const afterAllow = engine.mcpServers().find((s) => s.id === good.id)!;
    assert.equal(afterAllow.approvalStatus, "allowed");
    assert.equal(canApproveMcp(afterAllow, false), false);
    assert.equal(canDenyMcp(afterAllow, false), true);
    assert.equal(loadApprovals(homes.packdeck)[0]?.hash, good.approvalHash);

    // Secret in library pack never leaks via read or snapshot
    assert.equal(JSON.stringify(engine.readMcpServer(good.id)).includes("TOP_SECRET_PACK"), false);
    assert.equal(JSON.stringify(handlers["packdeck.parts"]()).includes("TOP_SECRET_PACK"), false);

    // Deny withdraws approval
    handlers["packdeck.part.deny"]({ id: good.id });
    assert.equal(loadApprovals(homes.packdeck).length, 0);
    assert.equal(engine.mcpServers().find((s) => s.id === good.id)!.approvalStatus, "needs-yes");
    assert.equal(fs.existsSync(agyLog), false);
  } finally {
    cleanup();
  }
});

// Rule 3 (property, 30 seeded toggle/restore orders): Toggling installed MCP servers across all
// editable JSON/TOML configs and restoring puts back exact bytes and never copies unrelated secrets into ~/.packdeck/.
test("formal rule 3: toggling and Restore restore exact bytes across random orders without leaking unrelated secrets (30 cases)", () => {
  const rng = mulberry32(991177);
  for (let i = 0; i < 30; i++) {
    const { root, homes, agyLog, binDir, cleanup } = makeTempHomes();
    try {
      const cred = `OAUTH_SECRET_${i}_${Math.floor(rng() * 1e8)}`;
      const claudeJson = path.join(root, ".claude.json");
      const claudeJsonOrig = JSON.stringify({
        oauthAccount: { email: "a@b.test", accessToken: cred },
        mcpServers: {
          s1: { command: "echo", args: ["1"], env: { K1: `ENV_${i}_A` } },
          s2: { type: "http", url: "https://s2.example/mcp", headers: { Authorization: `Bearer ${cred}` } },
        },
      }, null, 2) + "\n";
      const claudeSettings = path.join(homes.claude, "settings.json");
      const claudeSettingsOrig = JSON.stringify({
        model: "claude-opus-4-6",
        permissions: { allow: ["Read"] },
        mcpServers: { s3: { command: "echo", args: ["3"] } },
      }, null, 2) + "\n";
      const codexToml = path.join(homes.codex, "config.toml");
      const codexTomlOrig = `# keep comment\nmodel = "gpt-5"\n\n[mcp_servers.c1]\ncommand = "echo"\nargs = ["c1"]\n\n[mcp_servers.c2]\nurl = "https://c2.example/mcp"\n`;
      const opencodeJson = path.join(homes.opencode!, "opencode.json");
      const opencodeJsonOrig = JSON.stringify({
        theme: "dark",
        mcp: { o1: { type: "local", command: ["echo", "o1"], enabled: true } },
      }, null, 2) + "\n";

      writeFile(claudeJson, claudeJsonOrig);
      writeFile(claudeSettings, claudeSettingsOrig);
      writeFile(codexToml, codexTomlOrig);
      writeFile(opencodeJson, opencodeJsonOrig);

      const engine = openTestEngine(homes, binDir);
      const ids = engine.mcpServers().filter((s) => s.sourceKind === "installed").map((s) => s.id);
      // Shuffle disable order
      const shuffled = [...ids];
      for (let j = shuffled.length - 1; j > 0; j--) {
        const k = Math.floor(rng() * (j + 1));
        [shuffled[j], shuffled[k]] = [shuffled[k], shuffled[j]];
      }
      const pickCount = 1 + Math.floor(rng() * shuffled.length);
      for (const id of shuffled.slice(0, pickCount)) {
        const res = engine.toggleMcpServer(id, false);
        assert.equal(res.changed, true);
      }

      // Unrelated credentials/oauthAccount MUST NEVER appear in disabled-mcp.json!
      const stashRaw = fs.readFileSync(path.join(homes.packdeck, "disabled-mcp.json"), "utf8");
      assert.equal(stashRaw.includes("oauthAccount"), false);
      assert.equal(stashRaw.includes("accessToken"), false);
      assert.equal(stashRaw.includes("permissions"), false);

      // Restore puts back exact bytes for every single file.
      engine.restore(false);
      assert.equal(fs.readFileSync(claudeJson, "utf8"), claudeJsonOrig, `case ${i}: .claude.json byte mismatch`);
      assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeSettingsOrig, `case ${i}: settings.json byte mismatch`);
      assert.equal(fs.readFileSync(codexToml, "utf8"), codexTomlOrig, `case ${i}: codex config.toml byte mismatch`);
      assert.equal(fs.readFileSync(opencodeJson, "utf8"), opencodeJsonOrig, `case ${i}: opencode.json byte mismatch`);
      assert.equal(loadStashedMcp(homes.packdeck).length, 0);
      assert.equal(fs.existsSync(agyLog), false);
    } finally {
      cleanup();
    }
  }
});

// Rule 4 (bounded check): Command duplicates, command-vs-skill name collisions, quarantine toggle, and Restore.
test("formal rule 4: slash command duplicate & skill collision flags and exact-byte quarantine Restore", () => {
  const { homes, agyLog, binDir, cleanup } = makeTempHomes();
  try {
    const claudeCmd = path.join(homes.claude, "commands", "review.md");
    const claudeCmdText = "---\ndescription: Review command\n---\nCheck everything.\n";
    const grokCmd = path.join(homes.grok, "commands", "review.md");
    const grokCmdText = "---\ndescription: Grok review\n---\nCheck in grok.\n";
    const cursorCmd = path.join(homes.cursor!, "commands", "tidy.md");
    const codexPrompt = path.join(homes.codex, "prompts", "summary.md");
    const piPrompt = path.join(homes.pi!, "prompts", "standup.md");
    const opencodeCmd = path.join(homes.opencode!, "commands", "explain.md");

    writeFile(claudeCmd, claudeCmdText);
    writeFile(grokCmd, grokCmdText);
    writeFile(cursorCmd, "---\ndescription: Tidy\n---\nTidy code.\n");
    writeFile(codexPrompt, "---\ndescription: Summary\n---\nSummarize diff.\n");
    writeFile(piPrompt, "---\ndescription: Standup\n---\nDaily notes.\n");
    writeFile(opencodeCmd, "---\ndescription: Explain\n---\nExplain code.\n");
    writeFile(path.join(homes.claude, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review skill\n---\n# review\n");

    const engine = openTestEngine(homes, binDir);
    engine.scan();
    const cmds = engine.commands();
    assert.equal(cmds.length, 6);

    const claudeReview = cmds.find((c) => c.id === "claude:command:review.md")!;
    assert.ok(claudeReview.skillCollision, "claude /review must collide with skill review");
    assert.notEqual(claudeReview.duplicateStatus.status, "unique", "review appears in claude and grok");
    const codexCmd = cmds.find((c) => c.id === "codex:command:summary.md")!;
    assert.equal(codexCmd.deprecated, true);

    // Toggle off -> quarantined; Restore -> exact original bytes back
    const off = engine.toggleCommand(claudeReview.id, false);
    assert.equal(off.changed, true);
    assert.equal(fs.existsSync(claudeCmd), false);
    assert.equal(engine.commands().find((c) => c.id === claudeReview.id)!.quarantined, true);

    engine.restore(false);
    assert.equal(fs.existsSync(claudeCmd), true);
    assert.equal(fs.readFileSync(claudeCmd, "utf8"), claudeCmdText);
    assert.equal(fs.existsSync(agyLog), false);
  } finally {
    cleanup();
  }
});

// Rule 5 (bounded check): Contents summary never double-counts needs-approval or refused items present in both parts & snapshot.
test("formal rule 5: summarizeContents deduplicates needs-approval and refused across parts and snapshot records", () => {
  const counts = summarizeContents({
    skills: 2,
    hooks: [
      { id: "h1", sourceKind: "library", approvalStatus: "needs-yes", refused: null },
      { id: "h2", sourceKind: "library", approvalStatus: "refused", refused: "npx" },
    ],
    agents: 1,
    mcpServers: [
      { id: "m1", sourceKind: "library", approvalStatus: "needs-yes", refused: null },
      { id: "m2", sourceKind: "library", approvalStatus: "refused", refused: "wrapper" },
      { id: "m3", sourceKind: "installed", approvalStatus: undefined, refused: null },
    ],
    commands: 1,
    parts: [
      { id: "h1", kind: "hook", status: "needs-yes" },
      { id: "h2", kind: "hook", status: "refused", refused: "npx" },
      { id: "m1", kind: "server", status: "needs-yes" },
      { id: "m2", kind: "server", status: "refused", refused: "wrapper" },
      { id: "m4", kind: "server", status: "needs-yes" },
    ],
  });
  assert.equal(counts.skills, 2);
  assert.equal(counts.hooks, 2);
  assert.equal(counts.agents, 1);
  assert.equal(counts.mcp, 3);
  assert.equal(counts.commands, 1);
  assert.equal(counts.needsApproval, 3); // h1, m1, m4 (deduplicated)
  assert.equal(counts.refused, 2); // h2, m2 (deduplicated)
});
