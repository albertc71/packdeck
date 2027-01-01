// Formal verification checks for MCP server and slash command management (PACK-396).
// Covers redaction & zero execution, hash-bound approvals, exact-byte toggle & Restore,
// duplicate & skill-collision flags, Contents non-double-counting, and d:d-xr0rjz boundary.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { parseJsonOrJsonc } from "../src/hooks.ts";
import { HIDDEN_VALUE, loadStashedMcp, redactMcpArg, redactMcpUrl, redactShownEntry, saveStashedMcp, toggleMcpServer } from "../src/mcp.ts";
import { defaultHomes, entityAllowRoots, pluginSlug } from "../src/paths.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { quarantineEntity } from "../src/quarantine.ts";
import { loadEntityQuarantine, saveProfiles } from "../src/store.ts";
import { parseTomlMcpServers } from "../src/toml-edit.ts";
import type { Homes } from "../src/types.ts";
import { canApproveMcp, canDenyMcp, furtherStateLabels, summarizeContents } from "../desktop/src/panel/hub-shared.ts";
import { canLinkFiles } from "./link-swap.ts";
import { plainFolder } from "./scratch-folder.ts";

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
  const root = plainFolder("packdeck-mcp-formal-");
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

function pathKeyOf(env: NodeJS.ProcessEnv = process.env): string {
  return Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
}

function prependPath(dir: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const key = pathKeyOf(env);
  const current = env[key];
  return { ...env, [key]: current ? `${dir}${path.delimiter}${current}` : dir };
}

function writeRunnerStandIn(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    // Packdeck accepts only a Windows PE executable (.exe/.com) as a direct runner, never a .cmd batch shim.
    fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(dir, `${name}.exe`));
  } else {
    const file = path.join(dir, name);
    writeFile(file, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(file, 0o755);
  }
}

function openTestEngine(homes: Homes, binDir: string) {
  return openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
    registerWithCli: false,
    crewEnv: prependPath(binDir),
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
      assert.equal(redactMcpUrl(`bad url with ${secret}`).url, "(unparsed address hidden)");
      assert.equal(
        JSON.stringify(
          redactShownEntry({
            command: [`https://u:${secret}@example.com/bin`, "--token", secret],
            env: { [envKey]: secret },
            headers: { [headerKey]: secret },
          }),
        ).includes(secret),
        false,
        `case ${i}: redactShownEntry leaked secret`,
      );

      const engine = openTestEngine(homes, binDir);
      const handlers = createPanelRequests(engine);
      const list = engine.mcpServers();
      assert.equal(list.length, 2);
      const serializedList = JSON.stringify(list);
      assert.equal(serializedList.includes(secret), false, `case ${i}: secret leaked in mcpServers()`);
      const snap = handlers["packdeck.snapshot"]();
      assert.equal(JSON.stringify(snap).includes(secret), false, `case ${i}: secret leaked in snapshot`);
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

// Rule 2 (bounded check over named cases): Library MCP server approval requires exact 64-char SHA-256 hash;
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

    // Bounded invalid hash inputs (named examples only, not exhaustive over all 2^256 strings)
    const badHashes = ["", "short", "A".repeat(64), "0".repeat(64), good.approvalHash!.slice(0, 63) + (good.approvalHash!.endsWith("0") ? "1" : "0")];
    for (const h of badHashes) {
      assert.throws(() => handlers["packdeck.part.allow"]({ id: good.id, hash: h }));
      assert.equal(loadApprovals(homes.packdeck).length, 0);
    }

    // Refused server cannot be approved even with its own hash
    assert.throws(() => handlers["packdeck.part.allow"]({ id: bad.id, hash: bad.approvalHash! }));
    assert.equal(loadApprovals(homes.packdeck).length, 0);

    // CLI mcp on --hash refuses to bypass interactive parts allow confirmation
    const cliEnv = {
      ...prependPath(binDir),
      HOME: path.dirname(homes.packdeck),
      PACKDECK_HOME: homes.packdeck,
      PACKDECK_CLAUDE_HOME: homes.claude,
      PACKDECK_CODEX_HOME: homes.codex,
      PACKDECK_GROK_HOME: homes.grok,
    };
    const bypass = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "src/cli.ts", "mcp", "on", good.id, "--hash", good.approvalHash!],
      { env: cliEnv, encoding: "utf8" },
    );
    assert.notEqual(bypass.status, 0, "CLI mcp on --hash must refuse library approval");
    assert.match(bypass.stderr, /parts allow/i);
    assert.equal(loadApprovals(homes.packdeck).length, 0);

    // Exact hash succeeds
    handlers["packdeck.part.allow"]({ id: good.id, hash: good.approvalHash! });
    const afterAllow = engine.mcpServers().find((s) => s.id === good.id)!;
    assert.equal(afterAllow.approvalStatus, "allowed");
    assert.equal(canApproveMcp(afterAllow, false), false);
    assert.equal(canDenyMcp(afterAllow, false), true);
    assert.equal(loadApprovals(homes.packdeck)[0]?.hash, good.approvalHash);

    // Real library inspector projection (readMcpServer) AND IPC packdeck.parts must both redact secrets.
    assert.equal(JSON.stringify(engine.readMcpServer(good.id)).includes("TOP_SECRET_PACK"), false);
    assert.equal(JSON.stringify(handlers["packdeck.parts"]()).includes("TOP_SECRET_PACK"), false);
    const ipcParts = handlers["packdeck.parts"]() as Array<Record<string, unknown>>;
    for (const p of ipcParts) {
      assert.equal("command" in p, false, "IPC packdeck.parts must never expose raw command");
      assert.equal("launch" in p, false, "IPC packdeck.parts must never expose raw launch");
      assert.equal("writes" in p, false, "IPC packdeck.parts must never expose raw writes");
    }

    // Changing the server's script after inspection marks it changed and rejects the old hash
    const srvScript = path.join(filesRoot, "scripts", "srv.mjs");
    writeFile(srvScript, "export const ok = false;\n");
    const changed = engine.mcpServers().find((s) => s.id === good.id)!;
    assert.equal(changed.approvalStatus, "changed");
    assert.notEqual(changed.approvalHash, good.approvalHash);
    assert.throws(() => handlers["packdeck.part.allow"]({ id: good.id, hash: good.approvalHash! }), /changed/i);
    assert.equal(loadApprovals(homes.packdeck)[0]?.hash, good.approvalHash);
    writeFile(srvScript, "export const ok = true;\n");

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
      const settingsSecret = `SETTINGS_TOKEN_${i}_${Math.floor(rng() * 1e8)}`;
      const tomlSecret = `TOML_SECRET_${i}_${Math.floor(rng() * 1e8)}`;
      const opencodeSecret = `OPENCODE_SECRET_${i}_${Math.floor(rng() * 1e8)}`;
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
        apiKeyHelper: `echo ${settingsSecret}`,
        permissions: { allow: ["Read"] },
        mcpServers: { s3: { command: "echo", args: ["3"] } },
      }, null, 2) + "\n";
      // Intentionally NO trailing newline on TOML to verify surgical delta keeps unrelated settings untouched.
      const codexToml = path.join(homes.codex, "config.toml");
      const codexTomlOrig = `# keep comment\nmodel = "gpt-5"\nauth_token = "${tomlSecret}"\n\n[mcp_servers.c1]\ncommand = "echo"\nargs = ["c1"]\n\n[mcp_servers.c2]\nurl = "https://c2.example/mcp"`;
      const opencodeJsonc = path.join(homes.opencode!, "opencode.jsonc");
      const opencodeJsoncOrig = `{\n  // keep comment and unrelated secret\n  "theme": "dark",\n  "secretNote": "${opencodeSecret}",\n  "mcp": {\n    "o1": {\n      "type": "local",\n      "command": ["echo", "o1"],\n      "enabled": true,\n    },\n  },\n}\n`;

      writeFile(claudeJson, claudeJsonOrig);
      writeFile(claudeSettings, claudeSettingsOrig);
      writeFile(codexToml, codexTomlOrig);
      writeFile(opencodeJsonc, opencodeJsoncOrig);

      const engine = openTestEngine(homes, binDir);
      const ids = engine.mcpServers().filter((s) => s.sourceKind === "installed").map((s) => s.id);
      // Shuffle disable order
      const shuffled = [...ids];
      for (let j = shuffled.length - 1; j > 0; j--) {
        const k = Math.floor(rng() * (j + 1));
        [shuffled[j], shuffled[k]] = [shuffled[k], shuffled[j]];
      }
      const pickCount = 1 + Math.floor(rng() * shuffled.length);
      const pickedIds = shuffled.slice(0, pickCount);
      for (const id of pickedIds) {
        const res = engine.toggleMcpServer(id, false);
        assert.equal(res.changed, true);
      }

      // Assert valid disabled state AND unrelated keys intact BEFORE Restore!
      const cjAfter = JSON.parse(fs.readFileSync(claudeJson, "utf8")) as { oauthAccount?: { accessToken?: string }; mcpServers: Record<string, unknown> };
      assert.equal(cjAfter.oauthAccount?.accessToken, cred);
      if (pickedIds.includes("claude-json:mcp:s1")) assert.equal("s1" in cjAfter.mcpServers, false);
      if (pickedIds.includes("claude-json:mcp:s2")) assert.equal("s2" in cjAfter.mcpServers, false);
      const csAfter = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as { apiKeyHelper?: string; mcpServers: Record<string, unknown> };
      assert.equal(csAfter.apiKeyHelper, `echo ${settingsSecret}`);
      if (pickedIds.includes("claude-settings:mcp:s3")) assert.equal("s3" in csAfter.mcpServers, false);
      const tomlAfter = parseTomlMcpServers(fs.readFileSync(codexToml, "utf8"));
      if (pickedIds.includes("codex:mcp:c1")) assert.equal(tomlAfter.find((s) => s.name === "c1")?.enabled, false);
      if (pickedIds.includes("codex:mcp:c2")) assert.equal(tomlAfter.find((s) => s.name === "c2")?.enabled, false);
      const ocAfter = parseJsonOrJsonc(fs.readFileSync(opencodeJsonc, "utf8"))?.value as { secretNote?: string; mcp: Record<string, { enabled?: boolean }> };
      assert.equal(ocAfter.secretNote, opencodeSecret);
      if (pickedIds.includes("opencode-jsonc:mcp:o1")) assert.equal(ocAfter.mcp.o1.enabled, false);

      // Unrelated credentials/secrets MUST NEVER appear in disabled-mcp.json, and POSIX file mode must be 0o600!
      const stashPath = path.join(homes.packdeck, "disabled-mcp.json");
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(stashPath).mode & 0o777, 0o600, `case ${i}: disabled-mcp.json must be mode 0600`);
      }
      const stashEntries = loadStashedMcp(homes.packdeck);
      for (const e of stashEntries) {
        if (e.action === "stash") assert.equal(e.entryValue, undefined, "JSON stash should not duplicate entryValue beside delta");
      }
      const stashRaw = fs.readFileSync(stashPath, "utf8");
      assert.equal(stashRaw.includes("oauthAccount"), false);
      assert.equal(stashRaw.includes("accessToken"), false);
      assert.equal(stashRaw.includes("permissions"), false);
      assert.equal(stashRaw.includes(settingsSecret), false, `case ${i}: unrelated settings secret leaked into stash`);
      assert.equal(stashRaw.includes(tomlSecret), false, `case ${i}: unrelated TOML secret leaked into stash`);
      assert.equal(stashRaw.includes(opencodeSecret), false, `case ${i}: unrelated OpenCode JSONC secret leaked into stash`);

      // Restore puts back exact bytes for every single file.
      engine.restore(false);
      assert.equal(fs.readFileSync(claudeJson, "utf8"), claudeJsonOrig, `case ${i}: .claude.json byte mismatch`);
      assert.equal(fs.readFileSync(claudeSettings, "utf8"), claudeSettingsOrig, `case ${i}: settings.json byte mismatch`);
      assert.equal(fs.readFileSync(codexToml, "utf8"), codexTomlOrig, `case ${i}: codex config.toml byte mismatch`);
      assert.equal(fs.readFileSync(opencodeJsonc, "utf8"), opencodeJsoncOrig, `case ${i}: opencode.jsonc byte mismatch`);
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
    const piPrompt = path.join(homes.pi!, "prompts", "standup.md");
    const opencodeCmd = path.join(homes.opencode!, "commands", "explain.md");

    writeFile(claudeCmd, claudeCmdText);
    writeFile(grokCmd, grokCmdText);
    writeFile(cursorCmd, "---\ndescription: Tidy\n---\nTidy code.\n");
    writeFile(piPrompt, "---\ndescription: Standup\n---\nDaily notes.\n");
    writeFile(opencodeCmd, "---\ndescription: Explain\n---\nExplain code.\n");
    writeFile(path.join(homes.claude, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review skill\n---\n# review\n");

    const engine = openTestEngine(homes, binDir);
    engine.scan();
    const cmds = engine.commands();

    const claudeReview = cmds.find((c) => c.id === "claude:command:review.md")!;
    assert.ok(claudeReview.skillCollision, "claude /review must collide with skill review");
    assert.notEqual(claudeReview.duplicateStatus.status, "unique", "review appears in claude and grok");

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

// Captain's harness-support rule: offer management only for formats the target still loads.
test("native command management only reaches supported harness folders", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const cases = [
      ["claude", "claude", homes.claude, "commands", true],
      ["grok", "grok", homes.grok, "commands", true],
      ["cursor", "cursor", homes.cursor!, "commands", true],
      ["pi", "pi", homes.pi!, "prompts", true],
      ["pi", "pi", homes.pi!, "commands", false],
      ["opencode", "opencode", homes.opencode!, "commands", true],
      ["codex", "codex", homes.codex, "prompts", false],
      ["codex", "codex", homes.codex, "commands", false],
      ["antigravity", "gemini", homes.gemini, "commands", false],
      ["copilot", "copilot", homes.copilot!, "commands", false],
      ["kimi", "kimi-code", homes.kimiCode!, "commands", false],
    ] as const;
    const bytes = "---\ndescription: Review the staged diff\n---\nList the changed behavior and its tests.\n";
    const rows = cases.map(([harness, rootId, home, folder, managed]) => {
      const fileName = `${harness}-${folder}-review.md`;
      const file = path.join(home, folder, fileName);
      writeFile(file, bytes);
      return { harness, rootId, id: `${rootId}:command:${fileName}`, file, folder, fileName, managed };
    });
    const engine = openTestEngine(homes, binDir);
    engine.createProfile("Review");
    assert.deepEqual(engine.commands({ sourceKind: "installed" }).map(({ id }) => id).sort(),
      rows.filter(({ managed }) => managed).map(({ id }) => id).sort());
    for (const { harness, rootId, id, file, folder, fileName, managed } of rows) {
      assert.equal(engine.commands({ harness }).some((record) => record.id === id), managed, id);
      if (managed) {
        assert.deepEqual(engine.readCommand(id).command.harnesses, [harness]);
        assert.equal(engine.readCommand(id).content, bytes);
        assert.equal(engine.toggleCommand(id, false).changed, true);
        assert.equal(fs.existsSync(file), false);
        assert.equal(engine.toggleCommand(id, true).changed, true);
      } else {
        const refusal = harness === "pi" ? /outside allowed command folders/ : /no slash command found/;
        assert.throws(() => engine.readCommand(id), refusal);
        for (const enabled of [true, false]) assert.throws(() => engine.toggleCommand(id, enabled), /no slash command found/);
        assert.throws(() => engine.addToProfile("Review", `installed:${rootId}`, undefined, `${folder}/${fileName}`, { kind: "command", memberId: id }), /no slash command found/);
      }
      assert.equal(fs.readFileSync(file, "utf8"), bytes);
    }
  } finally {
    cleanup();
  }
});

test("retired Codex command members do not publish, and global Restore still owns old prompt backups", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const file = path.join(homes.codex, "prompts", "review.md");
    const neighbor = path.join(homes.codex, "prompts", "status.md");
    const bytes = "---\r\ndescription: Review a patch\r\n---\r\nFind regressions in the staged diff.\r\n";
    const neighborBytes = "Summarize my current branch.\n";
    const memberId = "codex:command:review.md";
    const packId = "installed:codex";
    const relativePath = "prompts/review.md";
    writeFile(file, bytes);
    writeFile(neighbor, neighborBytes);
    const member = { kind: "command" as const, packId, memberId, memberName: "review", relativePath };
    saveProfiles(homes.packdeck, [{ name: "Legacy", on: false, members: [member] }]);
    const engine = openTestEngine(homes, binDir);
    const enabled = engine.on("Legacy");
    assert.match(enabled.effects.join("\n"), /left out the command review.*allowed command folders/);
    const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("Legacy"));
    assert.equal(fs.existsSync(path.join(generated, "commands", "review.md")), false);
    assert.equal(fs.existsSync(path.join(generated, "command-skills", "review", "SKILL.md")), false);
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
    assert.deepEqual(engine.removeFromProfile("Legacy", packId, undefined, member).profile.members, []);

    const makeOldBackup = () => quarantineEntity(homes.packdeck, {
      entityKind: "command", id: memberId, packId, rootId: "codex", harness: "codex", harnesses: ["codex"],
      name: "review", relativePath, targetPath: file,
    }, entityAllowRoots(homes));
    const backup = makeOldBackup();
    assert.deepEqual(engine.commands({ harness: "codex" }), []);
    assert.throws(() => engine.readCommand(`${memberId}#quarantined`), /no slash command found/);
    assert.throws(() => engine.toggleCommand(memberId, true), /no slash command found/);
    const replacement = "Review this new patch instead.\n";
    writeFile(file, replacement);
    assert.match(engine.restore(false).join("\n"), /could not restore quarantined command review/i);
    assert.equal(fs.readFileSync(file, "utf8"), replacement);
    assert.equal(fs.readFileSync(backup.quarantinePath, "utf8"), bytes);
    fs.unlinkSync(file);
    engine.restore(false);
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
    assert.equal(fs.readFileSync(neighbor, "utf8"), neighborBytes);
    assert.deepEqual(loadEntityQuarantine(homes.packdeck), []);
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

test("TOML and OpenCode drift/ownership refusal keeps stash on both single re-enable and global Restore", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const codexToml = path.join(homes.codex, "config.toml");
    writeFile(codexToml, `[mcp_servers.c1]\ncommand = "echo"\nargs = ["c1"]\n`);
    const opencodeJsonc = path.join(homes.opencode!, "opencode.jsonc");
    writeFile(opencodeJsonc, `{\n  // comment\n  "mcp": {\n    "o1": { "type": "local", "command": ["echo", "o1"], "enabled": true, },\n  },\n}\n`);

    const engine = openTestEngine(homes, binDir);
    engine.toggleMcpServer("codex:mcp:c1", false);
    engine.toggleMcpServer("opencode-jsonc:mcp:o1", false);

    // User hand-edits both files after Packdeck wrote enabled=false (and adds an unrelated line so delta drifts).
    writeFile(codexToml, `# edited\n[mcp_servers.c1]\ncommand = "echo"\nargs = ["c1"]\nenabled = true\n`);
    writeFile(opencodeJsonc, `{\n  // edited\n  "mcp": {\n    "o1": { "type": "local", "command": ["echo", "o1"], "enabled": true },\n  },\n}\n`);

    // Individual re-enable must refuse and keep stash
    assert.throws(() => engine.toggleMcpServer("codex:mcp:c1", true));
    assert.throws(() => engine.toggleMcpServer("opencode-jsonc:mcp:o1", true));
    assert.equal(loadStashedMcp(homes.packdeck).length, 2);

    // Global Restore must refuse both, keep both stashes, and preserve user edits
    const notices = engine.restore(false);
    assert.ok(notices.some((n) => n.includes("c1")));
    assert.ok(notices.some((n) => n.includes("o1")));
    assert.equal(loadStashedMcp(homes.packdeck).length, 2);
    assert.ok(fs.readFileSync(codexToml, "utf8").includes("enabled = true"));
    assert.ok(fs.readFileSync(opencodeJsonc, "utf8").includes('"enabled": true'));
  } finally {
    cleanup();
  }
});

test("symlinked command root and leaf are never followed or read", (t) => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  try {
    const outsideDir = path.join(root, "outside");
    writeFile(path.join(outsideDir, "secret.md"), "TOP_SECRET_SYMLINK_FILE");
    // A standard Windows account cannot make file links; a directory junction at linked.md still exercises leaf-link refusal there.
    fs.mkdirSync(path.join(homes.claude, "commands"), { recursive: true });
    const linkedLeaf = path.join(homes.claude, "commands", "linked.md");
    if (canLinkFiles(t, root)) {
      fs.symlinkSync(path.join(outsideDir, "secret.md"), linkedLeaf);
    } else {
      fs.symlinkSync(outsideDir, linkedLeaf, "junction");
    }
    fs.symlinkSync(outsideDir, path.join(homes.grok, "commands"), "junction");

    const engine = openTestEngine(homes, binDir);
    const cmds = engine.commands();
    assert.equal(cmds.some((c) => c.sourceFile.includes("secret.md")), false);
    assert.equal(JSON.stringify(cmds).includes("TOP_SECRET_SYMLINK_FILE"), false);
    const linked = cmds.find((c) => c.id === "claude:command:linked.md");
    assert.ok(linked, "linked command leaf must be listed as read-only symlink metadata");
    assert.equal(linked.isSymlink, true);
    assert.equal(linked.states[0].canToggle, false);
    assert.throws(() => engine.readCommand(linked.id), /linked|outside allowed/i);
    // Grok symlinked root should yield zero commands
    assert.equal(cmds.some((c) => c.packId === "installed:grok"), false);
  } finally {
    cleanup();
  }
});

test("multi-root same-name library commands have distinct IDs and emit strictly by memberId", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const packRoot = path.join(homes.packdeck, "library", "multi-root");
    const filesRoot = path.join(packRoot, "files");
    writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "multi-root" }));
    writeFile(path.join(filesRoot, "commands", "deploy.md"), "---\ndescription: Root deploy\n---\nROOT_DEPLOY\n");
    writeFile(path.join(filesRoot, "sub", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sub-plugin" }));
    writeFile(path.join(filesRoot, "sub", "commands", "deploy.md"), "---\ndescription: Sub deploy\n---\nSUB_DEPLOY\n");
    writeFile(path.join(packRoot, "pack.json"), JSON.stringify({
      id: "multi-root",
      source: filesRoot,
      author: "test",
      commit: null,
      branch: null,
      defaultBranch: null,
      skills: [],
      installedPluginNames: [],
    }));

    const engine = openTestEngine(homes, binDir);
    const deploys = engine.commands().filter((c) => c.packId === "multi-root" && c.name === "deploy");
    assert.equal(deploys.length, 2, "must list both plugin roots separately");
    assert.notEqual(deploys[0].id, deploys[1].id, "command IDs must include plugin root");
    const subCmd = deploys.find((c) => c.id.includes(":sub:"))!;
    assert.ok(subCmd);

    engine.createProfile("OnlySub");
    engine.addToProfile("OnlySub", "multi-root", undefined, undefined, { kind: "command", memberId: subCmd.id, memberName: subCmd.name });
    engine.on("OnlySub");
    const pluginCmd = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("OnlySub"), "commands", "deploy.md");
    const emitted = fs.readFileSync(pluginCmd, "utf8");
    assert.ok(emitted.includes("SUB_DEPLOY"), "must emit the selected sub-root command");
    assert.equal(emitted.includes("ROOT_DEPLOY"), false, "must not emit the unselected root command");
  } finally {
    cleanup();
  }
});

test("embedded MCP server cannot be added alone and pre-existing profile member is omitted", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const packRoot = path.join(homes.packdeck, "library", "emb-pack");
    const filesRoot = path.join(packRoot, "files");
    writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "emb-pack" }));
    writeFile(
      path.join(filesRoot, "skills", "inline", "SKILL.md"),
      `---\nname: inline\ndescription: Inline skill\nmcpServers:\n  emb-srv:\n    command: echo\n    args:\n      - hello\n---\n# inline\n`,
    );
    writeFile(path.join(packRoot, "pack.json"), JSON.stringify({
      id: "emb-pack",
      source: filesRoot,
      author: "test",
      commit: null,
      branch: null,
      defaultBranch: null,
      skills: [{ packId: "emb-pack", name: "inline", author: "test", directory: path.join(filesRoot, "skills", "inline"), relativePath: "skills/inline" }],
      installedPluginNames: [],
    }));

    const engine = openTestEngine(homes, binDir);
    const emb = engine.mcpServers().find((s) => s.name === "emb-srv");
    assert.ok(emb && emb.declaredIn);
    engine.createProfile("EmbProfile");
    assert.throws(
      () => engine.addToProfile("EmbProfile", "emb-pack", undefined, undefined, { kind: "mcp", memberId: emb.id, memberName: emb.name }),
      /embedded/i,
    );

    // Simulate a pre-existing profile record holding the embedded MCP server alone
    const profilesPath = path.join(homes.packdeck, "profiles.json");
    const profiles = JSON.parse(fs.readFileSync(profilesPath, "utf8"));
    profiles[0].members.push({ packId: "emb-pack", kind: "mcp", memberId: emb.id, memberName: emb.name });
    writeFile(profilesPath, JSON.stringify(profiles, null, 2) + "\n");
    const res = engine.on("EmbProfile");
    assert.ok(res.effects.some((e) => e.includes("embedded") || e.includes("declaring file")));
  } finally {
    cleanup();
  }
});

test("approved-but-inactive library MCP server is not marked active-duplicate against an installed server", () => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  try {
    writeFile(path.join(root, ".claude.json"), JSON.stringify({
      mcpServers: { shared: { command: "echo", args: ["installed"] } },
    }, null, 2) + "\n");
    const packRoot = path.join(homes.packdeck, "library", "lib-dup");
    const filesRoot = path.join(packRoot, "files");
    writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "lib-dup" }));
    writeFile(path.join(filesRoot, "scripts", "srv.mjs"), "export const ok = true;\n");
    writeFile(path.join(filesRoot, ".mcp.json"), JSON.stringify({
      mcpServers: { shared: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/srv.mjs"] } },
    }, null, 2) + "\n");
    writeFile(path.join(packRoot, "pack.json"), JSON.stringify({
      id: "lib-dup",
      source: filesRoot,
      author: "test",
      commit: null,
      branch: null,
      defaultBranch: null,
      skills: [],
      installedPluginNames: [],
    }));

    const engine = openTestEngine(homes, binDir);
    const lib = engine.mcpServers().find((s) => s.sourceKind === "library" && s.name === "shared")!;
    engine.allowPart(lib.id, lib.approvalHash!);

    // Approved, NOT in any enabled profile -> NOT effectiveActive -> NOT active-duplicate
    const afterAllow = engine.mcpServers().filter((s) => s.name === "shared");
    const libAfter = afterAllow.find((s) => s.sourceKind === "library")!;
    const instAfter = afterAllow.find((s) => s.sourceKind === "installed")!;
    assert.equal(libAfter.effectiveActive, false);
    assert.notEqual(libAfter.duplicateStatus.status, "active-duplicate");
    assert.notEqual(instAfter.duplicateStatus.status, "active-duplicate");

    // Once added to an enabled profile -> effectiveActive -> active-duplicate
    engine.createProfile("ActiveDup");
    engine.addToProfile("ActiveDup", "lib-dup", undefined, undefined, { kind: "mcp", memberId: lib.id, memberName: lib.name });
    engine.on("ActiveDup");
    const activeBoth = engine.mcpServers().filter((s) => s.name === "shared");
    assert.equal(activeBoth.find((s) => s.sourceKind === "library")!.effectiveActive, true);
    assert.equal(activeBoth.find((s) => s.sourceKind === "library")!.duplicateStatus.status, "active-duplicate");
    assert.equal(activeBoth.find((s) => s.sourceKind === "installed")!.duplicateStatus.status, "active-duplicate");
  } finally {
    cleanup();
  }
});

test("concurrent modification before write aborts toggle without clobbering user edit or keeping stale stash", () => {
  const { root, homes, cleanup } = makeTempHomes();
  try {
    const claudeJson = path.join(root, ".claude.json");
    writeFile(claudeJson, JSON.stringify({ mcpServers: { s1: { command: "echo", args: ["1"] } } }, null, 2) + "\n");
    const allowRoots = [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])];
    const concurrentText = JSON.stringify({ mcpServers: { s1: { command: "echo", args: ["concurrent"] } } }, null, 2) + "\n";

    assert.throws(() => {
      toggleMcpServer(
        homes.packdeck,
        {
          homes,
          allowRoots,
          beforeWrite: () => {
            writeFile(claudeJson, concurrentText);
          },
        },
        "claude-json:mcp:s1",
        false,
      );
    }, /changed while Packdeck/i);
    assert.equal(fs.readFileSync(claudeJson, "utf8"), concurrentText, "concurrent user edit must be preserved");
    assert.equal(loadStashedMcp(homes.packdeck).length, 0, "stash must roll back on concurrent write failure");
  } finally {
    cleanup();
  }
});

test("corrupt disabled-mcp.json refuses writes without breaking snapshot or non-MCP global Restore", () => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  try {
    writeFile(path.join(root, ".claude.json"), JSON.stringify({ mcpServers: { s1: { command: "echo" } } }, null, 2) + "\n");
    const cmdPath = path.join(homes.claude, "commands", "kept.md");
    writeFile(cmdPath, "---\ndescription: Kept\n---\nHello.\n");
    const engine = openTestEngine(homes, binDir);
    engine.toggleCommand("claude:command:kept.md", false);
    assert.equal(fs.existsSync(cmdPath), false);

    writeFile(path.join(homes.packdeck, "disabled-mcp.json"), "{corrupt");
    assert.throws(() => loadStashedMcp(homes.packdeck), /corrupt/i);
    assert.throws(() => engine.toggleMcpServer("claude-json:mcp:s1", false), /corrupt/i);

    const handlers = createPanelRequests(engine);
    const snap = handlers["packdeck.snapshot"]() as { mcpStashError?: string };
    assert.match(snap.mcpStashError ?? "", /corrupt/i);

    const notices = engine.restore(false);
    assert.ok(notices.some((n) => n.includes("corrupt") || n.includes("MCP")));
    assert.equal(fs.existsSync(cmdPath), true, "quarantined command must still restore despite corrupt MCP stash");
  } finally {
    cleanup();
  }
});

test("TOML comment-bearing enabled=false restores on unrelated drift; changed env refuses via definitionHash; externally disabled is read-only", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const codexToml = path.join(homes.codex, "config.toml");
    writeFile(codexToml, `[mcp_servers.c1]\ncommand = "echo"\nargs = ["orig"]\nenv = { A = "1" }\n`);
    writeFile(path.join(homes.grok, "config.toml"), `[mcp_servers.ext]\ncommand = "echo"\nenabled = false # user disabled\n`);
    const engine = openTestEngine(homes, binDir);

    const ext = engine.mcpServers().find((s) => s.id === "grok:mcp:ext")!;
    assert.match(ext.readOnlyReason ?? "", /externally/i);

    engine.toggleMcpServer("codex:mcp:c1", false);
    // Unrelated edit + inline comment on enabled = false -> MUST succeed and preserve comment
    writeFile(codexToml, `# unrelated edit\n[mcp_servers.c1]\ncommand = "echo"\nargs = ["orig"]\nenv = { A = "1" }\nenabled = false # keep\n`);
    const restored = engine.toggleMcpServer("codex:mcp:c1", true);
    assert.equal(restored.changed, true);
    const restoredToml = fs.readFileSync(codexToml, "utf8");
    assert.equal(parseTomlMcpServers(restoredToml).find((s) => s.name === "c1")?.enabled, undefined);
    assert.ok(restoredToml.includes("# unrelated edit"), "unrelated TOML edit must stay intact");
    assert.ok(restoredToml.includes("# keep"), "hand-added inline comment on enabled=false must be preserved");

    // Disable again, then change ONLY env value while keeping enabled = false -> MUST refuse via definitionHash
    engine.toggleMcpServer("codex:mcp:c1", false);
    writeFile(codexToml, `[mcp_servers.c1]\ncommand = "echo"\nargs = ["orig"]\nenv = { A = "2" }\nenabled = false\n`);
    assert.throws(() => engine.toggleMcpServer("codex:mcp:c1", true), /replaced|settings changed/i);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
  } finally {
    cleanup();
  }
});

test("JSONC last-property removal with quoted comment restores cleanly after unrelated drift", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const cursorJson = path.join(homes.cursor!, "mcp.json");
    writeFile(
      cursorJson,
      `{\n  "theme": "a",\n  "mcpServers": {\n    "first": { "command": "echo" }, // "fake": { "command": "wrong" }\n    "last": { "command": "echo", "args": ["ok"] }\n  }\n}\n`,
    );
    const engine = openTestEngine(homes, binDir);
    engine.toggleMcpServer("cursor:mcp:last", false);
    const stash = loadStashedMcp(homes.packdeck).find((s) => s.id === "cursor:mcp:last")!;
    // Verify recorded lexical value span AND that unrelated drift restores the real entry (not any quoted comment text).
    assert.equal(typeof stash.delta?.valueOffset, "number");
    assert.equal(
      stash.delta!.removed.slice(stash.delta!.valueOffset!, stash.delta!.valueOffset! + stash.delta!.valueLength!),
      '{ "command": "echo", "args": ["ok"] }',
    );
    // Inject a quoted comment directly into the saved splice before the real property to prove valueOffset is used on restore.
    const stashFile = path.join(homes.packdeck, "disabled-mcp.json");
    const stashJson = JSON.parse(fs.readFileSync(stashFile, "utf8")) as { entries: Array<{ delta: { removed: string; valueOffset: number; valueLength: number } }> };
    const prefix = '/* "fake": { "command": "wrong" } */ ';
    stashJson.entries[0].delta.removed = prefix + stashJson.entries[0].delta.removed;
    stashJson.entries[0].delta.valueOffset += prefix.length;
    writeFile(stashFile, JSON.stringify(stashJson, null, 2) + "\n");
    // Unrelated edit forces drift fallback through extractEntryValueFromStash
    const afterOff = fs.readFileSync(cursorJson, "utf8").replace('"theme": "a"', '"theme": "b"');
    writeFile(cursorJson, afterOff);
    engine.toggleMcpServer("cursor:mcp:last", true);
    const reparsed = parseJsonOrJsonc(fs.readFileSync(cursorJson, "utf8"))?.value as { mcpServers: Record<string, { command?: string; args?: string[] }> };
    assert.deepEqual(reparsed.mcpServers.last, { command: "echo", args: ["ok"] });
  } finally {
    cleanup();
  }
});

test("recreated command while quarantined surfaces conflict and refuses another Off; ambiguous name-only remove refuses", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const cmdPath = path.join(homes.claude, "commands", "dup.md");
    writeFile(cmdPath, "---\ndescription: First\n---\nFIRST_VERSION\n");
    const engine = openTestEngine(homes, binDir);
    engine.toggleCommand("claude:command:dup.md", false);
    assert.equal(fs.existsSync(cmdPath), false);

    // Recreate live file at original path while first copy is quarantined
    writeFile(cmdPath, "---\ndescription: Second\n---\nSECOND_VERSION\n");
    const list = engine.commands().filter((c) => c.name === "dup");
    assert.equal(list.length, 2, "both live and quarantined conflict entries must be visible");
    const liveDup = list.find((c) => c.id === "claude:command:dup.md")!;
    const backupDup = list.find((c) => c.id === "claude:command:dup.md#quarantined")!;
    assert.ok(liveDup && backupDup);
    assert.equal(liveDup.states[0].canToggle, false, "live conflict row must not offer Off");
    assert.equal(backupDup.states[0].canToggle, false, "quarantined conflict row must not offer On");
    const readBackup = engine.readCommand("claude:command:dup.md#quarantined");
    assert.equal(readBackup.command.id, "claude:command:dup.md#quarantined");
    assert.equal(readBackup.command.states[0].canToggle, false);
    assert.throws(() => engine.toggleCommand("claude:command:dup.md", false), /Conflict: a quarantined backup also exists/i);
    assert.ok(fs.readFileSync(cmdPath, "utf8").includes("SECOND_VERSION"), "live file must remain untouched");

    // Ambiguous name-only profile removal refuses for commands
    const p1 = path.join(homes.packdeck, "library", "p1");
    const p2 = path.join(homes.packdeck, "library", "p2");
    writeFile(path.join(p1, "files", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p1" }));
    writeFile(path.join(p1, "files", "commands", "same.md"), "---\ndescription: p1\n---\np1\n");
    writeFile(path.join(p1, "pack.json"), JSON.stringify({ id: "p1", source: path.join(p1, "files"), author: "t", commit: null, branch: null, defaultBranch: null, skills: [], installedPluginNames: [] }));
    writeFile(path.join(p2, "files", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p2" }));
    writeFile(path.join(p2, "files", "commands", "same.md"), "---\ndescription: p2\n---\np2\n");
    writeFile(path.join(p2, "pack.json"), JSON.stringify({ id: "p2", source: path.join(p2, "files"), author: "t", commit: null, branch: null, defaultBranch: null, skills: [], installedPluginNames: [] }));

    engine.createProfile("Amb");
    engine.addToProfile("Amb", "p1", undefined, undefined, { kind: "command", memberId: "library:p1:.:commands/same.md", memberName: "same" });
    engine.addToProfile("Amb", "p2", undefined, undefined, { kind: "command", memberId: "library:p2:.:commands/same.md", memberName: "same" });
    assert.throws(() => engine.removeFromProfile("Amb", "", undefined, { kind: "command", memberName: "same" }), /multiple command members/i);
  } finally {
    cleanup();
  }
});

test("TOML lexical editor handles multiline values, quoted keys, and nonempty final table without trailing newline", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const codexToml = path.join(homes.codex, "config.toml");
    const orig = `[mcp_servers."my.srv"]\ncommand = "echo"\nnote = """\nhello\nenabled = true\n"""`;
    writeFile(codexToml, orig);
    const engine = openTestEngine(homes, binDir);
    const res = engine.toggleMcpServer("codex:mcp:my.srv", false);
    assert.equal(res.changed, true);
    const disabledText = fs.readFileSync(codexToml, "utf8");
    assert.ok(disabledText.includes('note = """\nhello\nenabled = true\n"""'), "multiline string must stay untouched");
    const parsed = parseTomlMcpServers(disabledText).find((s) => s.name === "my.srv")!;
    assert.equal(parsed.enabled, false);
    engine.restore(false);
    assert.equal(fs.readFileSync(codexToml, "utf8"), orig);
  } finally {
    cleanup();
  }
});

test("TOML and OpenCode refuse Restore when a disabled server is replaced by a different definition", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const codexToml = path.join(homes.codex, "config.toml");
    writeFile(codexToml, `[mcp_servers.c1]\ncommand = "echo"\nargs = ["orig"]\n`);
    const opencodeJson = path.join(homes.opencode!, "opencode.json");
    writeFile(opencodeJson, JSON.stringify({ mcp: { o1: { type: "local", command: ["echo", "orig"], enabled: true } } }, null, 2) + "\n");

    const engine = openTestEngine(homes, binDir);
    engine.toggleMcpServer("codex:mcp:c1", false);
    engine.toggleMcpServer("opencode:mcp:o1", false);

    // Replace both server definitions while keeping enabled = false!
    writeFile(codexToml, `[mcp_servers.c1]\ncommand = "different"\nargs = ["new"]\nenabled = false\n`);
    writeFile(opencodeJson, JSON.stringify({ mcp: { o1: { type: "local", command: ["different", "new"], enabled: false } } }, null, 2) + "\n");

    assert.throws(() => engine.toggleMcpServer("codex:mcp:c1", true), /replaced/i);
    assert.throws(() => engine.toggleMcpServer("opencode:mcp:o1", true), /replaced/i);
    assert.equal(loadStashedMcp(homes.packdeck).length, 2);
  } finally {
    cleanup();
  }
});

test("JSONC duplicate keys at root or server object are marked read-only and comment before comma stays intact", () => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  try {
    const opencodeJsonc = path.join(homes.opencode!, "opencode.jsonc");
    writeFile(
      opencodeJsonc,
      `{\n  "theme": "a",\n  "theme": "b",\n  "mcp": { "o1": { "type": "local", "command": ["echo"], "enabled": true } }\n}\n`,
    );
    const engine = openTestEngine(homes, binDir);
    const dupRoot = engine.mcpServers().find((s) => s.id === "opencode-jsonc:mcp:o1")!;
    assert.match(dupRoot.readOnlyReason ?? "", /duplicate keys/i);
    assert.throws(() => engine.toggleMcpServer(dupRoot.id, false), /duplicate keys/i);

    // Comment between value and comma is preserved when removing a JSONC server property
    const cursorJson = path.join(homes.cursor!, "mcp.json");
    writeFile(cursorJson, `{\n  "mcpServers": {\n    "a": { "command": "echo" } /* keep-comment */,\n    "b": { "command": "echo" }\n  }\n}\n`);
    engine.toggleMcpServer("cursor:mcp:a", false);
    assert.ok(fs.readFileSync(cursorJson, "utf8").includes("/* keep-comment */"), "comment before comma must be preserved");
    engine.restore(false);
    assert.equal(fs.readFileSync(cursorJson, "utf8"), `{\n  "mcpServers": {\n    "a": { "command": "echo" } /* keep-comment */,\n    "b": { "command": "echo" }\n  }\n}\n`);

    // Linked harness home (~/.claude -> outside dir) is never walked for commands
    const outside = path.join(root, "outside-claude");
    writeFile(path.join(outside, "commands", "evil.md"), "SECRET_LINKED_HOME");
    fs.rmSync(homes.claude, { recursive: true, force: true });
    fs.symlinkSync(outside, homes.claude, "junction");
    assert.equal(engine.commands().some((c) => c.packId === "installed:claude"), false);
  } finally {
    cleanup();
  }
});

// approved plan, "Clear state, words you know": search tells an allowed tool server a profile runs from one none runs,
// and names a moved command a profile's copy keeps on.
test("search says whether a profile brings an allowed tool server or a moved command to the agents", () => {
  const server = { transport: "stdio", sourceKind: "library", approvalStatus: "allowed", duplicateStatus: { status: "unique" } };
  assert.deepEqual(furtherStateLabels({ ...server, effectiveActive: true } as never), ["On in a profile"]);
  assert.deepEqual(furtherStateLabels({ ...server, effectiveActive: false } as never), ["Not in use"]);
  assert.deepEqual(furtherStateLabels({ quarantined: true, activeInProfiles: ["Work"], duplicateStatus: { status: "unique" } } as never), ["On in a profile"]);
});

test("unparseable library httpUrl fails closed and package-runner opt-in matches engine policy", () => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  const pathKey = pathKeyOf();
  const prevPath = process.env[pathKey];
  const runnerBin = path.join(root, "runner-bin");
  try {
    // Use uvx (a native .exe on Windows) for opt-in review; docs/plugin-parts.md keeps .cmd runners like npx refused on Windows.
    writeRunnerStandIn(runnerBin, "uvx");
    if (process.platform === "win32") {
      writeFile(path.join(runnerBin, "npx.cmd"), "@echo off\r\nexit /b 0\r\n");
    }
    // packParts resolves opt-in package runners against process.env.PATH, which lacks runners in isolated CI sandboxes.
    process.env[pathKey] = prevPath ? `${runnerBin}${path.delimiter}${prevPath}` : runnerBin;

    const secret = "SECRET_HTTPURL_TOKEN_99";
    const packRoot = path.join(homes.packdeck, "library", "runner-pack");
    const filesRoot = path.join(packRoot, "files");
    writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "runner-pack" }));
    writeFile(
      path.join(filesRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "bad-http": { type: "http", httpUrl: `not-a-valid-url ${secret}` },
          "pinned-runner": { command: "uvx", args: ["demo-mcp==1.2.3"] },
          ...(process.platform === "win32" ? { "cmd-npx": { command: "npx", args: ["-y", "demo-mcp@1.2.3"] } } : {}),
        },
      }, null, 2) + "\n",
    );
    writeFile(
      path.join(packRoot, "pack.json"),
      JSON.stringify({ id: "runner-pack", source: filesRoot, author: "t", commit: null, branch: null, defaultBranch: null, skills: [], installedPluginNames: [] }),
    );
    const engine = openTestEngine(homes, binDir);
    const badHttp = engine.mcpServers().find((s) => s.name === "bad-http")!;
    assert.equal(badHttp.url, "(unparsed address hidden)");
    assert.equal(badHttp.command, undefined);
    assert.equal(JSON.stringify(engine.readMcpServer(badHttp.id)).includes(secret), false);

    const pinnedOff = engine.mcpServers().find((s) => s.name === "pinned-runner")!;
    assert.equal(pinnedOff.approvalStatus, "refused");
    engine.setPackageRunners(true);
    const pinnedOn = engine.mcpServers().find((s) => s.name === "pinned-runner")!;
    assert.equal(pinnedOn.approvalStatus, "needs-yes");
    assert.equal(engine.readMcpServer(pinnedOn.id).mcp.approvalStatus, "needs-yes");
    assert.match(pinnedOn.id, /^server-/);
    if (process.platform === "win32") {
      // docs/plugin-parts.md keeps .cmd batch runners such as npx refused on Windows even after opt-in.
      const cmdNpx = engine.mcpServers().find((s) => s.name === "cmd-npx")!;
      assert.equal(cmdNpx.approvalStatus, "refused");
      assert.match(cmdNpx.refused ?? "", /not a Windows program Packdeck can check/);
    }

    // CLI profile add/remove resolves opaque server-... library MCP IDs.
    const cliEnv = {
      ...prependPath(binDir),
      HOME: path.dirname(homes.packdeck),
      PACKDECK_HOME: homes.packdeck,
      PACKDECK_CLAUDE_HOME: homes.claude,
      PACKDECK_CODEX_HOME: homes.codex,
      PACKDECK_GROK_HOME: homes.grok,
    };
    engine.createProfile("CliIds");
    const addRes = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "src/cli.ts", "profile", "add", "CliIds", "--mcp", pinnedOn.id],
      { env: cliEnv, encoding: "utf8" },
    );
    assert.equal(addRes.status, 0, addRes.stderr);
    const rmRes = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "src/cli.ts", "profile", "remove", "CliIds", "--mcp", pinnedOn.id],
      { env: cliEnv, encoding: "utf8" },
    );
    assert.equal(rmRes.status, 0, rmRes.stderr);
  } finally {
    if (prevPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = prevPath;
    cleanup();
  }
});

test("round-5: redactMcpUrl rejects non-web and hostless URLs fail-closed", () => {
  for (const bad of ["data:text/plain,TOP_SECRET", "file:///etc/passwd", "mailto:alice@example.com", "http://", "https://", "custom://user:pass@host/secret"]) {
    const out = redactMcpUrl(bad);
    assert.equal(out.url, "(unparsed address hidden)", `expected ${bad} to be hidden`);
    assert.equal(out.host, null);
  }
  const ok = redactMcpUrl("https://user:pass@example.com/mcp?api_key=SECRET&v=1");
  assert.equal(ok.host, "example.com");
  assert.equal(ok.url.includes("SECRET"), false);
  assert.equal(ok.url.includes("pass"), false);
});

test("round-5: TOML indented and alternate-quoted subtable edits fail both Off check and drift Restore", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const codexToml = path.join(homes.codex, "config.toml");
    const orig = `[mcp_servers.sub1]\ncommand = "echo"\nargs = ["ok"]\n  [mcp_servers."sub1".env]\n  TOKEN = "v1"\n`;
    writeFile(codexToml, orig);
    const engine = openTestEngine(homes, binDir);

    // Disable once, then edit the indented quoted subtable while keeping enabled = false -> MUST refuse Restore.
    engine.toggleMcpServer("codex:mcp:sub1", false);
    const disabled = fs.readFileSync(codexToml, "utf8");
    assert.ok(disabled.includes('TOKEN = "v1"'));
    writeFile(codexToml, disabled.replace('TOKEN = "v1"', 'TOKEN = "v2"'));
    assert.throws(() => engine.toggleMcpServer("codex:mcp:sub1", true), /replaced|edited/i);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);

    // Also test unrecognized subtable with alternate spacing/quotes caught on drift Restore.
    const orig2 = `[mcp_servers.sub2]\ncommand = "echo"\n[ mcp_servers . "sub2" . custom ]\nflag = 1\n`;
    writeFile(codexToml, orig2);
    fs.unlinkSync(path.join(homes.packdeck, "disabled-mcp.json"));
    engine.toggleMcpServer("codex:mcp:sub2", false);
    const disabled2 = fs.readFileSync(codexToml, "utf8");
    writeFile(codexToml, disabled2.replace("flag = 1", "flag = 2"));
    assert.throws(() => engine.toggleMcpServer("codex:mcp:sub2", true), /replaced|edited/i);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
  } finally {
    cleanup();
  }
});

test("round-5: invalid stash journal entries fail closed and mark installed switches read-only without crashing scan", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    writeFile(path.join(homes.cursor!, "mcp.json"), JSON.stringify({ mcpServers: { s1: { command: "echo" } } }, null, 2) + "\n");
    writeFile(path.join(homes.codex, "config.toml"), `[mcp_servers.c1]\ncommand = "echo"\n`);
    const badEntries = [
      // inconsistent previousEnabled: existed: false with value: true
      {
        id: "codex:mcp:c1", harness: "codex", rootId: "codex", sourceFile: path.join(homes.codex, "config.toml"),
        format: "toml", containerPath: ["mcp_servers"], serverKey: "c1", action: "set-enabled",
        delta: { start: 0, removed: "", replaced: "enabled = false\n" },
        previousEnabled: { existed: false, value: true },
        beforeFileSha256: "a".repeat(64), afterFileSha256: "b".repeat(64),
        serverSnapshot: { name: "c1", transport: "stdio" },
      },
      // negative delta.start
      {
        id: "cursor:mcp:s1", harness: "cursor", rootId: "cursor", sourceFile: path.join(homes.cursor!, "mcp.json"),
        format: "json", containerPath: ["mcpServers"], serverKey: "s1", action: "stash",
        delta: { start: -1, removed: "", replaced: "" },
        beforeFileSha256: "a".repeat(64), afterFileSha256: "b".repeat(64),
        serverSnapshot: { name: "s1", transport: "stdio" },
      },
      // invalid transport enum
      {
        id: "cursor:mcp:s1", harness: "cursor", rootId: "cursor", sourceFile: path.join(homes.cursor!, "mcp.json"),
        format: "json", containerPath: ["mcpServers"], serverKey: "s1", action: "stash",
        delta: { start: 0, removed: "x", replaced: "" },
        beforeFileSha256: "a".repeat(64), afterFileSha256: "b".repeat(64),
        serverSnapshot: { name: "s1", transport: "bogus" },
      },
    ];
    const engine = openTestEngine(homes, binDir);
    for (const bad of badEntries) {
      writeFile(path.join(homes.packdeck, "disabled-mcp.json"), JSON.stringify({ version: 1, entries: [bad] }, null, 2) + "\n");
      const list = engine.mcpServers();
      const s1 = list.find((s) => s.id === "cursor:mcp:s1")!;
      const c1 = list.find((s) => s.id === "codex:mcp:c1")!;
      assert.equal(s1.states[0].canToggle, false, "cursor switch must be read-only on corrupt journal");
      assert.equal(c1.states[0].canToggle, false, "codex switch must be read-only on corrupt journal");
      assert.match(s1.readOnlyReason ?? "", /ownership record/i);
    }
  } finally {
    cleanup();
  }
});

test("round-5: package-runner withdrawal refreshes an enabled profile with an individually selected MCP member", () => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  const pathKey = pathKeyOf();
  const prevPath = process.env[pathKey];
  const runnerBin = path.join(root, "runner-bin");
  try {
    writeRunnerStandIn(runnerBin, "uvx");
    // packParts resolves opt-in package runners against process.env.PATH rather than crewEnv.PATH.
    process.env[pathKey] = prevPath ? `${runnerBin}${path.delimiter}${prevPath}` : runnerBin;

    const packRoot = path.join(homes.packdeck, "library", "solo-mcp-pack");
    const filesRoot = path.join(packRoot, "files");
    writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "solo-mcp-pack" }));
    writeFile(path.join(filesRoot, ".mcp.json"), JSON.stringify({ mcpServers: { gh: { command: "uvx", args: ["demo-mcp==1.2.3"] } } }, null, 2) + "\n");
    writeFile(path.join(packRoot, "pack.json"), JSON.stringify({ id: "solo-mcp-pack", source: filesRoot, author: "t", commit: null, branch: null, defaultBranch: null, skills: [], installedPluginNames: [] }));

    const engine = openTestEngine(homes, binDir);
    engine.setPackageRunners(true);
    const gh = engine.mcpServers().find((s) => s.name === "gh" && s.sourceKind === "library")!;
    engine.allowPart(gh.id, gh.approvalHash!);

    engine.createProfile("Solo");
    engine.addToProfile("Solo", "", undefined, undefined, { kind: "mcp", memberId: gh.id, memberName: "gh" });
    engine.on("Solo");

    const generatedMcp = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("Solo"), ".mcp.json");
    assert.equal(fs.existsSync(generatedMcp), true, "individual MCP member must emit .mcp.json when approved");

    // Disable package runners -> must apply and remove from generated plugin (not skip apply!)
    const off = engine.setPackageRunners(false) as { packageRunners: string; commands?: unknown[] };
    assert.equal(off.packageRunners, "off");
    assert.equal(Array.isArray(off.commands), true, "turning off package runners must invoke apply for individual MCP members");
    assert.equal(fs.existsSync(generatedMcp), false, "generated .mcp.json must be removed when package runners turn off");
    assert.equal(loadApprovals(homes.packdeck).some((a) => a.id === gh.id), false, "saved approval for withdrawn package runner must be removed");
    assert.equal(engine.mcpServers().find((s) => s.id === gh.id)!.approvalStatus, "refused");
  } finally {
    if (prevPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = prevPath;
    cleanup();
  }
});

test("round-5: command conflict read/toggle consistency, live-only duplicate overlap, and CLI colon-name lookup", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const claudeCmd = path.join(homes.claude, "commands", "dup.md");
    const cursorCmd = path.join(homes.cursor!, "commands", "dup.md");
    writeFile(claudeCmd, "---\ndescription: claude dup\n---\nbody\n");
    const engine = openTestEngine(homes, binDir);

    // Quarantine claude:command:dup.md then recreate it -> conflict on both scan & read & toggle!
    engine.toggleCommand("claude:command:dup.md", false);
    writeFile(claudeCmd, "---\ndescription: recreated dup\n---\nnew body\n");

    const liveRead = engine.readCommand("claude:command:dup.md");
    assert.equal(liveRead.command.states[0].canToggle, false);
    assert.match(liveRead.command.states[0].detail ?? "", /Conflict:/);
    assert.throws(() => engine.toggleCommand("claude:command:dup.md#quarantined", true), /Conflict:/);

    // Live-only overlap: keep claude dup quarantined (no profile), add Cursor and Grok commands with the same name.
    fs.unlinkSync(claudeCmd);
    writeFile(cursorCmd, "---\ndescription: Cursor review\n---\nReview the staged diff.\n");
    const grokCmd = path.join(homes.grok, "commands", "dup.md");
    writeFile(grokCmd, "---\ndescription: grok dup\n---\nbody\n");
    assert.equal(engine.commands().find((c) => c.id === "cursor:command:dup.md")!.duplicateStatus.status, "shadowed");
    assert.equal(engine.commands().find((c) => c.id === "claude:command:dup.md")!.duplicateStatus.status, "shadowed");

    // Library command emitted check: matching bytes in profile claim active; mismatched bytes do not.
    const liveDupPack = path.join(homes.packdeck, "library", "emit-check");
    const emitFiles = path.join(liveDupPack, "files");
    writeFile(path.join(emitFiles, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "emit-check" }));
    writeFile(path.join(emitFiles, "commands", "same-out.md"), "---\ndescription: real\n---\nreal body\n");
    writeFile(path.join(liveDupPack, "pack.json"), JSON.stringify({ id: "emit-check", source: emitFiles, author: "t", commit: null, branch: null, defaultBranch: null, skills: [], installedPluginNames: [] }));
    engine.createProfile("EmitProf");
    engine.addToProfile("EmitProf", "emit-check", undefined, undefined, { kind: "command", memberId: "library:emit-check:.:commands/same-out.md", memberName: "same-out" });
    engine.on("EmitProf");
    assert.deepEqual(engine.commands().find((c) => c.id === "library:emit-check:.:commands/same-out.md")!.activeInProfiles, ["EmitProf"]);
    writeFile(path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("EmitProf"), "commands", "same-out.md"), "different content\n");
    const afterCmdCorrupt = engine.commands().find((c) => c.id === "library:emit-check:.:commands/same-out.md")!;
    assert.deepEqual(afterCmdCorrupt.activeHarnesses, ["codex", "grok"], "the Codex skill and separate Grok publication survive a changed Claude command");
    const emitSkillPath = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("EmitProf"), "command-skills", "same-out", "SKILL.md");
    if (fs.existsSync(emitSkillPath)) fs.unlinkSync(emitSkillPath);
    assert.deepEqual(engine.commands().find((c) => c.id === afterCmdCorrupt.id)!.activeHarnesses, ["grok"]);
    fs.unlinkSync(path.join(homes.grok, "plugins", pluginSlug("EmitProf"), "commands", "same-out.md"));
    assert.equal(engine.commands().find((c) => c.id === afterCmdCorrupt.id)!.activeInProfiles, undefined);

    // CLI colon-containing MCP name resolves as a name when no exact ID matches.
    const packRoot = path.join(homes.packdeck, "library", "colon-pack");
    const filesRoot = path.join(packRoot, "files");
    writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "colon-pack" }));
    writeFile(path.join(filesRoot, ".mcp.json"), JSON.stringify({ mcpServers: { "alpha:beta": { command: "echo", args: ["hi"] } } }, null, 2) + "\n");
    writeFile(path.join(packRoot, "pack.json"), JSON.stringify({ id: "colon-pack", source: filesRoot, author: "t", commit: null, branch: null, defaultBranch: null, skills: [], installedPluginNames: [] }));

    engine.createProfile("ColonProf");
    const cliEnv = {
      ...prependPath(binDir),
      HOME: path.dirname(homes.packdeck),
      PACKDECK_HOME: homes.packdeck,
      PACKDECK_CLAUDE_HOME: homes.claude,
      PACKDECK_CODEX_HOME: homes.codex,
      PACKDECK_GROK_HOME: homes.grok,
    };
    const addRes = spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", "profile", "add", "ColonProf", "--mcp", "alpha:beta"], { env: cliEnv, encoding: "utf8" });
    assert.equal(addRes.status, 0, addRes.stderr);
    const rmRes = spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", "profile", "remove", "ColonProf", "--mcp", "alpha:beta"], { env: cliEnv, encoding: "utf8" });
    assert.equal(rmRes.status, 0, rmRes.stderr);
  } finally {
    cleanup();
  }
});

test("round-6: stashed record redaction, pre-write journal validation, and bad source bindings", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const cursorFile = path.join(homes.cursor!, "mcp.json");
    writeFile(cursorFile, JSON.stringify({ mcpServers: { s1: { url: "https://example.com/mcp" } } }, null, 2) + "\n");
    const engine = openTestEngine(homes, binDir);
    engine.toggleMcpServer("cursor:mcp:s1", false);

    // Rewrite snapshot fields inside disabled-mcp.json with legacy unredacted non-web URL + secret arg.
    const stashPath = path.join(homes.packdeck, "disabled-mcp.json");
    const journal = JSON.parse(fs.readFileSync(stashPath, "utf8")) as { version: number; entries: Array<Record<string, unknown>> };
    const snap = journal.entries[0].serverSnapshot as Record<string, unknown>;
    snap.url = "data:text/plain,OLD_BACKUP_SECRET";
    snap.host = "should-not-leak";
    snap.args = ["--token", "OLD_ARG_SECRET"];
    fs.writeFileSync(stashPath, JSON.stringify(journal, null, 2) + "\n");

    const scanned = engine.mcpServers().find((s) => s.id === "cursor:mcp:s1")!;
    assert.equal(scanned.url, "(unparsed address hidden)");
    assert.equal(scanned.host, null);
    assert.equal(JSON.stringify(scanned).includes("OLD_BACKUP_SECRET"), false);
    assert.equal(JSON.stringify(scanned).includes("OLD_ARG_SECRET"), false);

    const direct = engine.readMcpServer("cursor:mcp:s1").mcp;
    assert.equal(direct.url, "(unparsed address hidden)");
    assert.equal(direct.host, null);
    assert.equal(JSON.stringify(direct).includes("OLD_BACKUP_SECRET"), false);

    // Pre-write validation: invalid entryValue and bad format/source binding must refuse BEFORE overwriting disk.
    const beforeBytes = fs.readFileSync(stashPath, "utf8");
    const badEntry = structuredClone(journal.entries[0]);
    badEntry.entryValue = "not-an-object";
    assert.throws(() => saveStashedMcp(homes.packdeck, [badEntry as never]), /invalid entry/i);
    assert.equal(fs.readFileSync(stashPath, "utf8"), beforeBytes);

    const badBinding = structuredClone(journal.entries[0]);
    badBinding.action = "set-enabled";
    badBinding.previousEnabled = { existed: false, value: null };
    assert.throws(() => saveStashedMcp(homes.packdeck, [badBinding as never]), /invalid entry/i);
    assert.equal(fs.readFileSync(stashPath, "utf8"), beforeBytes);
  } finally {
    cleanup();
  }
});

test("round-6: TOML array-of-tables reorder fails both guarded Off and drift Restore; enabled subtable is read-only", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  try {
    const codexToml = path.join(homes.codex, "config.toml");
    const orig = `[mcp_servers.ord]\ncommand = "echo"\n[[mcp_servers.ord.items]]\nk = "first"\n[[mcp_servers.ord.items]]\nk = "second"\n`;
    const reordered = `[mcp_servers.ord]\ncommand = "echo"\n[[mcp_servers.ord.items]]\nk = "second"\n[[mcp_servers.ord.items]]\nk = "first"\n`;
    writeFile(codexToml, orig);
    const engine = openTestEngine(homes, binDir);

    // Return orig to scan reads and reordered to toggleMcpServer's guarded read so ordinary Off compares the real scanned digest.
    const realReadFileSync = fs.readFileSync.bind(fs);
    let sawScanRead = false;
    let sawGuardedRead = false;
    const origFsRead = fs.readFileSync;
    (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof p === "string" && path.resolve(p) === path.resolve(codexToml)) {
        const stack = new Error().stack ?? "";
        if (stack.includes("scanMcpAndPartSummaries")) {
          sawScanRead = true;
          return orig;
        }
        sawGuardedRead = true;
        return reordered;
      }
      return (realReadFileSync as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync;
    try {
      assert.throws(
        () => toggleMcpServer(homes.packdeck, { homes, allowRoots: entityAllowRoots(homes) }, "codex:mcp:ord", false),
        /changed since it was scanned/i,
      );
      assert.equal(sawScanRead, true, "expected scan read to receive original bytes");
      assert.equal(sawGuardedRead, true, "expected guarded Off read to receive reordered bytes");
    } finally {
      (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = origFsRead;
    }
    assert.equal(fs.readFileSync(codexToml, "utf8"), orig, "failed guarded Off must not write config.toml");
    assert.equal(loadStashedMcp(homes.packdeck).length, 0, "failed guarded Off must not write disabled-mcp.json");

    // Fresh Off succeeds; reordering while disabled MUST refuse drift Restore and keep stash.
    writeFile(codexToml, orig);
    engine.toggleMcpServer("codex:mcp:ord", false);
    const disabled = fs.readFileSync(codexToml, "utf8");
    writeFile(codexToml, disabled.replace('k = "first"\n[[mcp_servers.ord.items]]\nk = "second"', 'k = "second"\n[[mcp_servers.ord.items]]\nk = "first"'));
    assert.throws(() => engine.toggleMcpServer("codex:mcp:ord", true), /replaced|edited/i);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);

    // Empty subtable named "enabled" marks server read-only without inserting a conflicting scalar.
    writeFile(codexToml, `[mcp_servers.en]\ncommand = "echo"\n[mcp_servers.en.enabled]\n`);
    const enRec = engine.mcpServers().find((s) => s.id === "codex:mcp:en")!;
    assert.equal(enRec.states[0].canToggle, false);
    assert.match(enRec.readOnlyReason ?? "", /subtable|enabled/i);
    assert.throws(() => engine.toggleMcpServer("codex:mcp:en", false), /subtable|enabled/i);
  } finally {
    cleanup();
  }
});

test("round-6: recreated symlink conflict refuses read/toggle; identical library commands only mark winner active", () => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  try {
    const cmdPath = path.join(homes.claude, "commands", "sym.md");
    const outside = path.join(root, "outside-secret.md");
    writeFile(outside, "TOP_SECRET_LINK_TARGET\n");
    writeFile(cmdPath, "---\ndescription: orig\n---\norig\n");
    const engine = openTestEngine(homes, binDir);

    engine.toggleCommand("claude:command:sym.md", false);
    // Point recreated link at a nonexistent target so only lstatSync (not existsSync) sees destination occupancy.
    fs.symlinkSync(path.join(root, "does-not-exist.md"), cmdPath, "junction");

    // Reading the live ID must report the conflict rather than returning the quarantined backup.
    assert.throws(() => engine.readCommand("claude:command:sym.md"), /Conflict:/);
    // Toggling the #quarantined ID must report the conflict rather than missing-record.
    assert.throws(() => engine.toggleCommand("claude:command:sym.md#quarantined", true), /Conflict:/);

    // Identical same-name library commands in two packs -> only the published winner claims activeInProfiles.
    const makePack = (id: string) => {
      const pr = path.join(homes.packdeck, "library", id);
      const fr = path.join(pr, "files");
      writeFile(path.join(fr, ".claude-plugin", "plugin.json"), JSON.stringify({ name: id }));
      writeFile(path.join(fr, "commands", "dup-win.md"), "---\ndescription: same\n---\nsame body\n");
      writeFile(path.join(pr, "pack.json"), JSON.stringify({ id, source: fr, author: "t", commit: null, branch: null, defaultBranch: null, skills: [], installedPluginNames: [] }));
    };
    makePack("win-a");
    makePack("win-b");
    engine.createProfile("WinProf");
    engine.addToProfile("WinProf", "win-a", undefined, undefined, { kind: "command", memberId: "library:win-a:.:commands/dup-win.md", memberName: "dup-win" });
    engine.addToProfile("WinProf", "win-b", undefined, undefined, { kind: "command", memberId: "library:win-b:.:commands/dup-win.md", memberName: "dup-win" });
    engine.on("WinProf");
    const allCmds = engine.commands();
    const recA = allCmds.find((c) => c.id === "library:win-a:.:commands/dup-win.md")!;
    const recB = allCmds.find((c) => c.id === "library:win-b:.:commands/dup-win.md")!;
    const winners = [recA, recB].filter((r) => r.activeInProfiles?.includes("WinProf"));
    assert.equal(winners.length, 1, "exactly one identical same-name command may claim activeInProfiles");
  } finally {
    cleanup();
  }
});

test("round-7: exact stash source path, JSON delta property key, invalid TOML scalar reason, double-dot command name, independent skill/command verification, and corrupt publication record", () => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  try {
    // 1. Stash pointing to a matching basename (mcp.json) at another allowed source (pi) is refused on both On and Restore.
    const cursorFile = path.join(homes.cursor!, "mcp.json");
    const decoyFile = path.join(homes.pi!, "mcp.json");
    writeFile(cursorFile, JSON.stringify({ mcpServers: { s1: { command: "echo" } } }, null, 2) + "\n");
    writeFile(decoyFile, JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
    const engine = openTestEngine(homes, binDir);
    engine.toggleMcpServer("cursor:mcp:s1", false);
    const stashPath = path.join(homes.packdeck, "disabled-mcp.json");
    const origJournal = fs.readFileSync(stashPath, "utf8");
    const parsed = JSON.parse(origJournal) as { version: number; entries: Array<Record<string, unknown>> };
    parsed.entries[0].sourceFile = decoyFile;
    writeFile(stashPath, JSON.stringify(parsed, null, 2) + "\n");
    assert.throws(() => engine.toggleMcpServer("cursor:mcp:s1", true), /configured source/i);
    const restoreNotices = engine.restore(false);
    assert.ok(restoreNotices.some((n) => /configured source/i.test(n)));
    assert.equal(fs.readFileSync(decoyFile, "utf8"), JSON.stringify({ mcpServers: {} }, null, 2) + "\n");

    // 2. JSON drift Restore refuses when delta.removed names a different property than stash.serverKey.
    writeFile(stashPath, origJournal);
    writeFile(cursorFile, JSON.stringify({ mcpServers: { unrelated: { command: "keep" } } }, null, 2) + "\n");
    const mismatched = JSON.parse(origJournal) as { version: number; entries: Array<{ delta: { removed: string; valueOffset?: number; valueLength?: number } }> };
    mismatched.entries[0].delta.removed = mismatched.entries[0].delta.removed.replace('"s1"', '"wrongKey"');
    if (typeof mismatched.entries[0].delta.valueOffset === "number") {
      mismatched.entries[0].delta.valueOffset += 6;
    }
    writeFile(stashPath, JSON.stringify(mismatched, null, 2) + "\n");
    assert.throws(() => engine.toggleMcpServer("cursor:mcp:s1", true), /property name/i);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);

    // 3. Non-boolean TOML scalar enabled flag is read-only in scan and refused without leaking raw config value.
    const secretVal = "SUPER_RAW_FLAG_TOKEN";
    writeFile(path.join(homes.codex, "config.toml"), `[mcp_servers.badflag]\ncommand = "echo"\nenabled = "${secretVal}"\n`);
    const badFlag = engine.mcpServers().find((s) => s.id === "codex:mcp:badflag")!;
    assert.equal(badFlag.states[0].canToggle, false);
    assert.equal((badFlag.readOnlyReason ?? "").includes(secretVal), false);
    assert.throws(
      () => engine.toggleMcpServer("codex:mcp:badflag", false),
      (err: unknown) => err instanceof Error && /non-boolean/i.test(err.message) && !err.message.includes(secretVal),
    );

    // 4. Legitimate double-dot inside command filename is tracked consistently across conflict scan, read, and toggle.
    const ddCmd = path.join(homes.claude, "commands", "foo..bar.md");
    writeFile(ddCmd, "---\ndescription: dd\n---\nbody\n");
    engine.toggleCommand("claude:command:foo..bar.md", false);
    fs.symlinkSync(path.join(root, "missing-target.md"), ddCmd, "junction");
    const ddBackup = engine.commands().find((c) => c.id === "claude:command:foo..bar.md#quarantined");
    assert.ok(ddBackup, "double-dot filename conflict backup must get #quarantined id");
    assert.equal(ddBackup.states[0].canToggle, false);
    assert.throws(() => engine.readCommand("claude:command:foo..bar.md"), /Conflict:/);
    assert.throws(() => engine.toggleCommand("claude:command:foo..bar.md#quarantined", true), /Conflict:/);

    // 5. Missing/edited derived skill does NOT hide a valid Claude command, and does NOT treat Codex as live.
    const indPack = path.join(homes.packdeck, "library", "ind-cmd");
    const indFiles = path.join(indPack, "files");
    writeFile(path.join(indFiles, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "ind-cmd" }));
    writeFile(path.join(indFiles, "commands", "only-cl.md"), "---\ndescription: ind\n---\nind body\n");
    writeFile(path.join(indPack, "pack.json"), JSON.stringify({ id: "ind-cmd", source: indFiles, author: "t", commit: null, branch: null, defaultBranch: null, skills: [], installedPluginNames: [] }));
    writeFile(path.join(homes.codex, "prompts", "only-cl.md"), "---\ndescription: codex live\n---\nbody\n");
    engine.createProfile("IndProf");
    engine.addToProfile("IndProf", "ind-cmd", undefined, undefined, { kind: "command", memberId: "library:ind-cmd:.:commands/only-cl.md", memberName: "only-cl" });
    engine.on("IndProf");
    const skillCopy = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("IndProf"), "command-skills", "only-cl", "SKILL.md");
    if (fs.existsSync(skillCopy)) fs.unlinkSync(skillCopy);
    const indRec = engine.commands().find((c) => c.id === "library:ind-cmd:.:commands/only-cl.md")!;
    assert.deepEqual(indRec.activeInProfiles, ["IndProf"], "Claude command stays active when derived skill is removed");
    assert.deepEqual(indRec.activeHarnesses, ["claude", "grok"], "Codex must not be marked live when derived skill is missing");
    assert.equal(indRec.duplicateStatus.status, "unique", "a retired Codex prompt must not appear as a duplicate");

    // 6. Malformed .packdeck-commands.json (bad skillFile traversal) must not crash scanCommands.
    const recPath = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("IndProf"), ".packdeck-commands.json");
    writeFile(recPath, JSON.stringify({ commands: [{ id: "library:ind-cmd:.:commands/only-cl.md", file: "commands/only-cl.md", sha256: "a".repeat(64), skillFile: "../outside", skillSha256: "b".repeat(64) }] }));
    assert.doesNotThrow(() => engine.commands());
  } finally {
    cleanup();
  }
});

test("round-8: aliased home stash restore, JSONC comments beside separator and mismatch refusal on drift, unavailable publication record notice, and unverified ancestor route", () => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  try {
    // 1. Directory alias for cursor home: Off records checked destination; On and Restore restore exact bytes.
    const realCursor = path.join(root, "real-cursor");
    const aliasCursor = path.join(root, "alias-cursor");
    const aliasedFile = path.join(realCursor, "mcp.json");
    const aliasedOrig = JSON.stringify({ mcpServers: { aliased: { command: "echo", args: ["keep-me"] } } }, null, 2) + "\n";
    writeFile(aliasedFile, aliasedOrig);
    fs.symlinkSync(realCursor, aliasCursor, "junction");
    const aliasHomes: Homes = { ...homes, cursor: aliasCursor };
    const aliasEngine = openTestEngine(aliasHomes, binDir);
    aliasEngine.toggleMcpServer("cursor:mcp:aliased", false);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    assert.ok(!fs.readFileSync(aliasedFile, "utf8").includes("aliased"));
    aliasEngine.toggleMcpServer("cursor:mcp:aliased", true);
    assert.equal(loadStashedMcp(homes.packdeck).length, 0);
    assert.equal(fs.readFileSync(aliasedFile, "utf8"), aliasedOrig);
    aliasEngine.toggleMcpServer("cursor:mcp:aliased", false);
    aliasEngine.restore(false);
    assert.equal(loadStashedMcp(homes.packdeck).length, 0);
    assert.equal(fs.readFileSync(aliasedFile, "utf8"), aliasedOrig);

    // Wrong destination inside allowRoots still refuses even for an aliased home.
    const decoyFile = path.join(homes.pi!, "mcp.json");
    writeFile(decoyFile, JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
    aliasEngine.toggleMcpServer("cursor:mcp:aliased", false);
    const tamperedDest = loadStashedMcp(homes.packdeck).map((e) => ({ ...e, sourceFile: decoyFile }));
    saveStashedMcp(homes.packdeck, tamperedDest);
    assert.throws(() => aliasEngine.toggleMcpServer("cursor:mcp:aliased", true), /points to .* instead of configured source/i);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    saveStashedMcp(homes.packdeck, []);
    writeFile(aliasedFile, aliasedOrig);

    // 2. JSONC comments before and after `:` succeed on real Off-then-drift Restore.
    const cursorFile = path.join(homes.cursor!, "mcp.json");
    const jsoncOrig = `{\n  "mcpServers": {\n    "keep": { "command": "true" },\n    "csep" /* before */ : /* after */ { "command": "echo", "args": ["ok"] }\n  }\n}\n`;
    writeFile(cursorFile, jsoncOrig);
    const engine = openTestEngine(homes, binDir);
    engine.toggleMcpServer("cursor:mcp:csep", false);
    const afterOff = fs.readFileSync(cursorFile, "utf8");
    const drifted = afterOff.replace('"command": "true"', '"command": "true", "note": "unrelated"');
    writeFile(cursorFile, drifted);
    const restored = engine.toggleMcpServer("cursor:mcp:csep", true);
    assert.equal(restored.changed, true);
    const finalParsed = parseJsonOrJsonc(fs.readFileSync(cursorFile, "utf8"))!.value as { mcpServers: Record<string, unknown> };
    assert.deepEqual(finalParsed.mcpServers.csep, { command: "echo", args: ["ok"] });

    // 2b. Drift Restore refuses tampered valueLength (end mismatch), tampered definition, and missing definitionHash on both On and global Restore.
    writeFile(cursorFile, jsoncOrig);
    engine.toggleMcpServer("cursor:mcp:csep", false);
    const afterOff2 = fs.readFileSync(cursorFile, "utf8");
    const drifted2 = afterOff2.replace('"command": "true"', '"command": "true", "note": "unrelated"');
    writeFile(cursorFile, drifted2);
    const validStash = loadStashedMcp(homes.packdeck);
    const badEnd = validStash.map((e) => {
      const removed = e.delta!.removed + " ";
      return { ...e, delta: { ...e.delta!, removed, valueLength: e.delta!.valueLength! + 1 } };
    });
    saveStashedMcp(homes.packdeck, badEnd);
    assert.throws(() => engine.toggleMcpServer("cursor:mcp:csep", true), /property name or value span/i);
    assert.equal(fs.readFileSync(cursorFile, "utf8"), drifted2);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    const restoreBadEnd = engine.restore(false);
    assert.ok(restoreBadEnd.some((n) => /property name or value span/i.test(n)));
    assert.equal(fs.readFileSync(cursorFile, "utf8"), drifted2);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);

    const badDef = validStash.map((e) => {
      const removed = e.delta!.removed.replace('"ok"', '"TAMPERED"');
      return { ...e, delta: { ...e.delta!, removed, valueLength: e.delta!.valueLength! + 6 } };
    });
    saveStashedMcp(homes.packdeck, badDef);
    assert.throws(() => engine.toggleMcpServer("cursor:mcp:csep", true), /does not match its recorded definition/i);
    assert.equal(fs.readFileSync(cursorFile, "utf8"), drifted2);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    const restoreBadDef = engine.restore(false);
    assert.ok(restoreBadDef.some((n) => /does not match its recorded definition/i.test(n)));
    assert.equal(fs.readFileSync(cursorFile, "utf8"), drifted2);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);

    const missingHash = validStash.map((e) => {
      const snap = { ...e.serverSnapshot };
      delete snap.definitionHash;
      return { ...e, serverSnapshot: snap };
    });
    saveStashedMcp(homes.packdeck, missingHash);
    assert.throws(() => engine.toggleMcpServer("cursor:mcp:csep", true), /lacks a full definition hash/i);
    assert.equal(fs.readFileSync(cursorFile, "utf8"), drifted2);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    const restoreMissingHash = engine.restore(false);
    assert.ok(restoreMissingHash.some((n) => /lacks a full definition hash/i.test(n)));
    assert.equal(fs.readFileSync(cursorFile, "utf8"), drifted2);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    saveStashedMcp(homes.packdeck, []);

    // 3. Publication record errors, absent pre-upgrade record, and malformed row beside valid row.
    const claudeCmd = path.join(homes.claude, "commands", "pub-warn.md");
    writeFile(claudeCmd, "---\ndescription: pw\n---\nbody\n");
    engine.createProfile("PubWarn");
    engine.addToProfile("PubWarn", "installed:claude", undefined, undefined, { kind: "command", memberId: "claude:command:pub-warn.md", memberName: "pub-warn" });
    engine.on("PubWarn");
    engine.toggleCommand("claude:command:pub-warn.md", false);
    const recPath = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("PubWarn"), ".packdeck-commands.json");

    // 3a. Corrupt record warns on quarantined backup AND stays visible when a conflict exists.
    writeFile(recPath, "{corrupt");
    const qRec = engine.commands().find((c) => c.id === "claude:command:pub-warn.md")!;
    assert.match(qRec.states[0].detail ?? "", /Publication status unverified/i);
    writeFile(claudeCmd, "---\ndescription: recreated\n---\nnew body\n");
    const conflictRec = engine.commands().find((c) => c.id === "claude:command:pub-warn.md#quarantined")!;
    assert.match(conflictRec.states[0].detail ?? "", /Conflict:/i);
    assert.match(conflictRec.states[0].detail ?? "", /Publication status unverified/i);
    fs.unlinkSync(claudeCmd);

    // 3b. Absent record on enabled command-bearing profile still warns (never looks like verified absence).
    fs.unlinkSync(recPath);
    const absentRec = engine.commands().find((c) => c.id === "claude:command:pub-warn.md")!;
    assert.match(absentRec.states[0].detail ?? "", /Publication status unverified/i);

    // Editing the marketplace record invalidates even its plausible row. Only the independent Grok copy survives.
    const emittedCmdFile = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("PubWarn"), "commands", "pub-warn.md");
    const emittedBytes = fs.readFileSync(emittedCmdFile);
    const emittedSha = crypto.createHash("sha256").update(emittedBytes).digest("hex");
    const plausible = { id: "claude:command:pub-warn.md", file: "commands/pub-warn.md", sha256: emittedSha };
    writeFile(recPath, JSON.stringify({ commands: [plausible] }));
    assert.deepEqual(engine.commands().find((c) => c.id === plausible.id)!.activeHarnesses, ["grok"]);
    writeFile(recPath, JSON.stringify({ commands: [plausible, { id: "broken-row", file: "../escape", sha256: "not-a-sha" }] }));
    const mixedRec = engine.commands().find((c) => c.id === "claude:command:pub-warn.md")!;
    assert.deepEqual(mixedRec.activeInProfiles, ["PubWarn"]);
    assert.deepEqual(mixedRec.activeHarnesses, ["grok"]);
    assert.match(mixedRec.states[0].detail ?? "", /Publication status unverified/i);
    const grokCopy = path.join(homes.grok, "plugins", pluginSlug("PubWarn"));
    fs.renameSync(grokCopy, `${grokCopy}.aside`);
    const noCopy = engine.commands().find((c) => c.id === mixedRec.id)!;
    assert.equal(noCopy.activeInProfiles, undefined);
    assert.equal(noCopy.activeHarnesses, undefined);
    assert.match(noCopy.states[0].detail ?? "", /Publication status unverified/i);
    fs.renameSync(`${grokCopy}.aside`, grokCopy);

    // 4. Linked parent folder after quarantine marks backup read-only with unverified route (never offers On),
    // and keeps the publication warning alongside the route warning.
    const commandsDir = path.join(homes.claude, "commands");
    const movedDir = path.join(root, "real-commands");
    fs.renameSync(commandsDir, movedDir);
    fs.symlinkSync(movedDir, commandsDir, "junction");
    const unvScan = engine.commands().find((c) => c.id === "claude:command:pub-warn.md")!;
    assert.equal(unvScan.states[0].canToggle, false);
    assert.match(unvScan.states[0].detail ?? "", /Cannot verify restore route/i);
    assert.match(unvScan.states[0].detail ?? "", /Publication status unverified/i);
    const unvRead = engine.readCommand("claude:command:pub-warn.md").command;
    assert.equal(unvRead.states[0].canToggle, false);
    assert.match(unvRead.states[0].detail ?? "", /Cannot verify restore route/i);
    assert.match(unvRead.states[0].detail ?? "", /Publication status unverified/i);
    assert.throws(() => engine.toggleCommand("claude:command:pub-warn.md", true), /cannot verify restore route/i);
  } finally {
    cleanup();
  }
});

test("round-11: case-distinct allowed settings paths are refused on case-sensitive volumes", (t) => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    const upperCursor = path.join(root, "CaseCursor");
    const lowerCursor = path.join(root, "casecursor");
    const upperFile = path.join(upperCursor, "mcp.json");
    const lowerFile = path.join(lowerCursor, "mcp.json");
    const serverOrig = JSON.stringify({ mcpServers: { cs: { command: "echo", args: ["upper"] } } }, null, 2) + "\n";
    writeFile(upperFile, serverOrig);
    if (fs.existsSync(lowerCursor)) return t.skip("requires a case-sensitive filesystem");
    writeFile(lowerFile, JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
    const csHomes: Homes = { ...homes, cursor: upperCursor };
    const csEngine = openEngine({
      home: csHomes.packdeck,
      homes: csHomes,
      allowRoots: [...new Set([...entityAllowRoots(csHomes), lowerCursor, ...csHomes.skillRoots.map((r) => r.path)])],
      registerWithCli: false,
      crewEnv: prependPath(binDir),
    });
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    csEngine.toggleMcpServer("cursor:mcp:cs", false);
    const csTampered = loadStashedMcp(homes.packdeck).map((e) => ({ ...e, sourceFile: lowerFile }));
    saveStashedMcp(homes.packdeck, csTampered);
    assert.throws(() => csEngine.toggleMcpServer("cursor:mcp:cs", true), /points to .* instead of configured source/i);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    const csRestoreNotices = csEngine.restore(false);
    assert.ok(csRestoreNotices.some((n) => /points to .* instead of configured source/i.test(n)));
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    assert.equal(fs.readFileSync(lowerFile, "utf8"), JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
  } finally {
    Object.defineProperty(process, "platform", origPlatform);
    cleanup();
  }
});

test("round-10: moved-and-aliased stash location refusal, JSON stash enabled flag binding, library command publication uncertainty, and linked ancestor above harness home", () => {
  const { root, homes, binDir, cleanup } = makeTempHomes();
  try {
    // 1. After Off records a canonical location, moving that directory and placing an alias there must refuse On and Restore.
    const movedTarget = path.join(root, "moved-cursor");
    const origCursor = homes.cursor!;
    const origCursorFile = path.join(origCursor, "mcp.json");
    writeFile(origCursorFile, JSON.stringify({ mcpServers: { mv: { command: "echo", args: ["orig"] } } }, null, 2) + "\n");
    const engine = openTestEngine(homes, binDir);
    engine.toggleMcpServer("cursor:mcp:mv", false);
    fs.renameSync(origCursor, movedTarget);
    fs.symlinkSync(movedTarget, origCursor, "junction");
    assert.throws(() => engine.toggleMcpServer("cursor:mcp:mv", true), /points to .* instead of configured source/i);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    const mvNotices = engine.restore(false);
    assert.ok(mvNotices.some((n) => /points to .* instead of configured source/i.test(n)));
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    fs.unlinkSync(origCursor);
    fs.renameSync(movedTarget, origCursor);
    saveStashedMcp(homes.packdeck, []);

    // 2. JSON stash binds the entire removed value including any `enabled` property on both On and global Restore.
    const cursorFile = path.join(homes.cursor!, "mcp.json");
    const jsonWithEnabled = `{\n  "mcpServers": {\n    "keep": { "command": "true" },\n    "flagSrv": { "command": "echo", "enabled": true }\n  }\n}\n`;
    writeFile(cursorFile, jsonWithEnabled);
    engine.toggleMcpServer("cursor:mcp:flagSrv", false);
    const afterOff = fs.readFileSync(cursorFile, "utf8");
    const drifted = afterOff.replace('"command": "true"', '"command": "true", "note": "unrelated"');
    writeFile(cursorFile, drifted);
    const flipped = loadStashedMcp(homes.packdeck).map((e) => {
      const removed = e.delta!.removed.replace('"enabled": true', '"enabled": false');
      return { ...e, delta: { ...e.delta!, removed, valueLength: e.delta!.valueLength! + 1 } };
    });
    const validEnabledStash = loadStashedMcp(homes.packdeck);
    saveStashedMcp(homes.packdeck, flipped);
    assert.throws(() => engine.toggleMcpServer("cursor:mcp:flagSrv", true), /does not match its recorded definition/i);
    assert.equal(fs.readFileSync(cursorFile, "utf8"), drifted);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    const flippedNotices = engine.restore(false);
    assert.ok(flippedNotices.some((n) => /does not match its recorded definition/i.test(n)));
    assert.equal(fs.readFileSync(cursorFile, "utf8"), drifted);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    // Unmodified valid backup still restores `"enabled": true` cleanly after unrelated drift.
    saveStashedMcp(homes.packdeck, validEnabledStash);
    const okDrift = engine.toggleMcpServer("cursor:mcp:flagSrv", true);
    assert.equal(okDrift.changed, true);
    assert.equal(loadStashedMcp(homes.packdeck).length, 0);
    const okParsed = parseJsonOrJsonc(fs.readFileSync(cursorFile, "utf8"))!.value as { mcpServers: Record<string, unknown> };
    assert.deepEqual(okParsed.mcpServers.flagSrv, { command: "echo", enabled: true });

    // 3. Library command scan and direct read both surface publication uncertainty when metadata is missing.
    const packRoot = path.join(homes.packdeck, "library", "lib-pub");
    const filesRoot = path.join(packRoot, "files");
    writeFile(path.join(filesRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "lib-pub" }));
    writeFile(path.join(filesRoot, "commands", "libcmd.md"), "---\ndescription: Library cmd\n---\nRun.\n");
    writeFile(path.join(packRoot, "pack.json"), JSON.stringify({
      id: "lib-pub",
      source: filesRoot,
      author: "tester",
      commit: null,
      branch: null,
      defaultBranch: null,
      skills: [],
      installedPluginNames: [],
    }, null, 2) + "\n");
    const libCmd = engine.commands().find((c) => c.sourceKind === "library" && c.name === "libcmd")!;
    engine.createProfile("LibPub");
    engine.addToProfile("LibPub", "lib-pub", undefined, undefined, { kind: "command", memberId: libCmd.id, memberName: libCmd.name });
    engine.on("LibPub");
    const libRecPath = path.join(homes.packdeck, "generated", "marketplace", "plugins", pluginSlug("LibPub"), ".packdeck-commands.json");
    fs.unlinkSync(libRecPath);
    assert.deepEqual(engine.commands().find((c) => c.id === libCmd.id)!.activeHarnesses, ["grok"]);
    fs.unlinkSync(path.join(homes.grok, "plugins", pluginSlug("LibPub"), ".packdeck-commands.json"));
    const libScan = engine.commands().find((c) => c.id === libCmd.id)!;
    assert.equal(libScan.activeInProfiles, undefined);
    assert.ok(libScan.states.every((s) => /Publication status unverified/i.test(s.detail ?? "")));
    const libRead = engine.readCommand(libCmd.id).command;
    assert.equal(libRead.activeInProfiles, undefined);
    assert.ok(libRead.states.every((s) => /Publication status unverified/i.test(s.detail ?? "")));

    // 4. Symlink ABOVE the harness home blocks backup restore preflight across scan, read, and toggle.
    const realParent = path.join(root, "real-parent");
    const aliasParent = path.join(root, "alias-parent");
    const nestedClaude = path.join(realParent, ".claude");
    const nestedCmd = path.join(nestedClaude, "commands", "above.md");
    writeFile(nestedCmd, "---\ndescription: above\n---\nbody\n");
    const nestedHomes: Homes = { ...homes, claude: nestedClaude };
    const nestedEngine = openTestEngine(nestedHomes, binDir);
    nestedEngine.toggleCommand("claude:command:above.md", false);
    // Retarget via a parent alias above .claude (simulating a parent directory turning into a symlink).
    const manifestPath = path.join(homes.packdeck, "disabled", "entities.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Array<{ id: string; originalPath: string }>;
    fs.symlinkSync(realParent, aliasParent, "junction");
    const aliasedHomes: Homes = { ...homes, claude: path.join(aliasParent, ".claude") };
    const aliasedOrig = path.join(aliasParent, ".claude", "commands", "above.md");
    const updatedManifest = manifest.map((m) => (m.id === "claude:command:above.md" ? { ...m, originalPath: aliasedOrig } : m));
    writeFile(manifestPath, JSON.stringify(updatedManifest, null, 2) + "\n");
    const aliasedEngine = openTestEngine(aliasedHomes, binDir);
    const aboveScan = aliasedEngine.commands().find((c) => c.id === "claude:command:above.md")!;
    assert.equal(aboveScan.states[0].canToggle, false);
    assert.match(aboveScan.states[0].detail ?? "", /Cannot verify restore route/i);
    const aboveRead = aliasedEngine.readCommand("claude:command:above.md").command;
    assert.equal(aboveRead.states[0].canToggle, false);
    assert.match(aboveRead.states[0].detail ?? "", /Cannot verify restore route/i);
    assert.throws(() => aliasedEngine.toggleCommand("claude:command:above.md", true), /cannot verify restore route/i);
  } finally {
    cleanup();
  }
});

test("round-12: own __proto__ property is preserved in guarded Off, OpenCode drift Restore, and JSON drift Restore", () => {
  const { homes, binDir, cleanup } = makeTempHomes();
  const origReadFileSync = fs.readFileSync;
  try {
    const engine = openTestEngine(homes, binDir);

    // 1. Guarded Off detects a changed own __proto__ property (top-level and nested in env) between scan and guarded read.
    const cursorFile = path.join(homes.cursor!, "mcp.json");
    const protoOld = `{\n  "mcpServers": {\n    "keep": { "command": "true" },\n    "protoSrv": { "command": "echo", "__proto__": { "x": "top-old" }, "env": { "__proto__": "old" } }\n  }\n}\n`;
    const protoNew = protoOld.replace('"old"', '"new"');
    writeFile(cursorFile, protoOld);
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (typeof p === "string" && path.resolve(p) === path.resolve(cursorFile)) {
        const stack = new Error().stack ?? "";
        return stack.includes("scanMcpAndPartSummaries") ? protoOld : protoNew;
      }
      return origReadFileSync.call(fs, p as never, opts as never);
    }) as typeof fs.readFileSync;
    try {
      assert.throws(() => engine.toggleMcpServer("cursor:mcp:protoSrv", false), /changed since it was scanned/i);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(fs.readFileSync(cursorFile, "utf8"), protoOld);
    assert.equal(loadStashedMcp(homes.packdeck).length, 0);

    // 2. JSON drift Restore detects a changed top-level own __proto__ property in the saved backup.
    engine.toggleMcpServer("cursor:mcp:protoSrv", false);
    const driftedJson = fs.readFileSync(cursorFile, "utf8").replace('"command": "true"', '"command": "true", "note": "x"');
    writeFile(cursorFile, driftedJson);
    const tamperedJsonStash = loadStashedMcp(homes.packdeck).map((e) => ({
      ...e,
      delta: { ...e.delta!, removed: e.delta!.removed.replace('"top-old"', '"top-new"') },
    }));
    saveStashedMcp(homes.packdeck, tamperedJsonStash);
    assert.throws(() => engine.toggleMcpServer("cursor:mcp:protoSrv", true), /does not match its recorded definition/i);
    assert.equal(fs.readFileSync(cursorFile, "utf8"), driftedJson);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    const jsonNotices = engine.restore(false);
    assert.ok(jsonNotices.some((n) => /does not match its recorded definition/i.test(n)));
    assert.equal(fs.readFileSync(cursorFile, "utf8"), driftedJson);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    saveStashedMcp(homes.packdeck, []);

    // 3. OpenCode drift Restore detects a changed own __proto__ property in the live disabled server.
    const ocFile = path.join(homes.opencode!, "opencode.json");
    const ocOrig = `{\n  "mcp": {\n    "keep": { "type": "local", "command": ["true"], "enabled": true },\n    "ocProto": { "type": "local", "command": ["echo"], "env": { "__proto__": "old" }, "enabled": true }\n  }\n}\n`;
    writeFile(ocFile, ocOrig);
    engine.toggleMcpServer("opencode:mcp:ocProto", false);
    const driftedOc = fs.readFileSync(ocFile, "utf8")
      .replace('"command": ["true"]', '"command": ["true"], "timeout": 5')
      .replace('"old"', '"new"');
    writeFile(ocFile, driftedOc);
    assert.throws(() => engine.toggleMcpServer("opencode:mcp:ocProto", true), /settings changed/i);
    assert.equal(fs.readFileSync(ocFile, "utf8"), driftedOc);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
    const ocNotices = engine.restore(false);
    assert.ok(ocNotices.some((n) => /settings changed/i.test(n)));
    assert.equal(fs.readFileSync(ocFile, "utf8"), driftedOc);
    assert.equal(loadStashedMcp(homes.packdeck).length, 1);
  } finally {
    fs.readFileSync = origReadFileSync;
    cleanup();
  }
});
