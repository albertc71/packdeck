import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import {
  createBoundedStreamCollector,
  HOOK_DIALECTS,
  isSensitiveEnvVar,
  MAX_HOOK_OUTPUT_BYTES,
  parseHookVerdict,
  scrubHookEnv,
  type HookDialect,
} from "../src/hook-runner.ts";
import { MAX_HOOK_TIMEOUT_MS, MIN_HOOK_TIMEOUT_MS, resolveTimeoutMs } from "../src/hook-timeouts.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";
import { nodeLaunchLines } from "./hook-stand-ins.ts";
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

function pick<T>(items: readonly T[], rng: () => number): T {
  return items[Math.floor(rng() * items.length)];
}

function makeTempHomes(): { root: string; homes: Homes; cleanup: () => void } {
  const root = plainFolder("packdeck-hook-formal-");
  const base = defaultHomes(root);
  const grokSystem = path.join(root, "etc-grok");
  const homes: Homes = { ...base, grokSystem };
  for (const dir of [
    homes.packdeck,
    homes.claude,
    homes.codex,
    homes.gemini,
    homes.grok,
    grokSystem,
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
  return { root, homes, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

// Formal Rule 1 (Property test, fixed seed 0x5041434b):
// No sensitive host environment variable nor any PACKDECK_JOB_* control variable ever enters a hook test
// child environment unless explicitly opted in (and PACKDECK_JOB_* never enters even with opt-in), and
// secret values never appear in the preview's kept or stripped structures.
test("formal rule 1: environment scrubbing and explicit opt-in property check (2000 cases, seed 0x5041434b)", () => {
  const rng = mulberry32(0x5041434b);
  const substringSensitive = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "GROK_AUTH_TOKEN",
    "XAI_API_KEY",
    "DB_PASSWORD",
    "REDIS_URL",
    "DATABASE_URL",
    "CLIENT_SECRET",
    "PRIVATE_SIGNING_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "STRIPE_LIVE_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CUSTOM_AUTH_HEADER",
    "SESSION_COOKIE",
  ];
  const prefixSensitive = [
    "AWS_REGION_OVERRIDE",
    "GROK_AUTH_ENDPOINT",
    "INFINITARY_INTERNAL_FLAG",
    "PACKDECK_JOB_LINE",
    "PACKDECK_JOB_CANCEL",
    "PACKDECK_JOB_RESULT",
    "SSH_AUTH_SOCK",
    "GPG_AGENT_INFO",
  ];
  const safeTemplates = [
    "PATH",
    "LANG",
    "TERM",
    "TZ",
    "USER",
    "SHELL",
    "EDITOR",
    "NO_COLOR",
    "CI",
    "NODE_ENV",
    "MY_APP_MODE",
    "LOCALE_NAME",
  ];

  const cases = Number(process.env.PACKDECK_FORMAL_CASES || "2000");
  for (let i = 0; i < cases; i += 1) {
    const baseEnv: NodeJS.ProcessEnv = {};
    const optIn: string[] = [];
    const secretValues = new Map<string, string>();
    const safeValues = new Map<string, string>();

    const sensCount = 1 + Math.floor(rng() * 8);
    for (let s = 0; s < sensCount; s += 1) {
      let name: string;
      if (rng() < 0.7) {
        name = pick(substringSensitive, rng);
        if (rng() < 0.25) name = `PRE_${i}_${name}`;
      } else {
        name = pick(prefixSensitive, rng);
        if (rng() < 0.25 && name !== "SSH_AUTH_SOCK" && name !== "GPG_AGENT_INFO") name = `${name}_${i}`;
      }
      if (rng() < 0.3) name = name.toLowerCase();
      const val = `SECRET_VAL_${i}_${s}_${Math.floor(rng() * 1e9)}`;
      baseEnv[name] = val;
      secretValues.set(name, val);
      if (rng() < 0.25) optIn.push(name);
    }

    const safeCount = 1 + Math.floor(rng() * 5);
    for (let k = 0; k < safeCount; k += 1) {
      const name = `${pick(safeTemplates, rng)}_${k}`;
      const val = `SAFE_VAL_${i}_${k}`;
      baseEnv[name] = val;
      safeValues.set(name, val);
    }

    const res = scrubHookEnv(baseEnv, { envOptIn: optIn });
    const previewSerialized = JSON.stringify({ kept: res.kept, stripped: res.stripped, optedIn: res.optedIn });
    const optInSet = new Set(optIn);
    const optInUpper = new Set(optIn.map((n) => n.toUpperCase()));

    for (const [name, val] of secretValues.entries()) {
      const isJobCtrl = /^PACKDECK_JOB_/i.test(name);
      assert.equal(isSensitiveEnvVar(name), true, `expected ${name} to classify as sensitive`);
      const wasOptedIn = process.platform === "win32" ? optInUpper.has(name.toUpperCase()) : optInSet.has(name);
      if (isJobCtrl || !wasOptedIn) {
        assert.equal(res.childEnv[name], undefined, `case ${i}: ${name} must not leak into childEnv`);
        assert.ok(res.stripped.includes(name), `case ${i}: ${name} must be listed in stripped`);
      } else {
        assert.equal(res.childEnv[name], val, `case ${i}: opted-in ${name} must reach childEnv`);
        assert.ok(res.optedIn.includes(name), `case ${i}: opted-in ${name} must appear in optedIn`);
      }
      assert.equal(previewSerialized.includes(val), false, `case ${i}: secret value for ${name} must never appear in preview`);
    }

    for (const [name, val] of safeValues.entries()) {
      assert.equal(isSensitiveEnvVar(name), false, `case ${i}: safe var ${name} must not classify as sensitive`);
      assert.equal(res.childEnv[name], val, `case ${i}: safe var ${name} must stay in childEnv`);
    }
  }
});

// Formal Rule 2 (Bounded exhaustive check):
// Across every hook source/state (installed, library needs-yes/allowed/changed/refused, policy, stashed,
// quarantined) and kind (command, http, extension, prompt), previewing, running without confirmation/matching
// previewHash, running a refused library hook, or running an HTTP hook without allowHttp NEVER executes a
// script or makes a network request, and NO preview or test run EVER creates or modifies approvals.json.
test("formal rule 2: bounded check of never-autorun, HTTP dry-run default, and zero permanent approvals.json mutation", async () => {
  const { root, homes, cleanup } = makeTempHomes();
  let httpHits = 0;
  const server = http.createServer((_req, res) => {
    httpHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const marker = path.join(root, "executed.marker");
    const cmdScript = path.join(homes.claude, "hooks", "mark.mjs");
    fs.mkdirSync(path.dirname(cmdScript), { recursive: true });
    fs.writeFileSync(cmdScript, `#!${process.execPath}\nimport fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\nconsole.log("{}");\n`);
    if (process.platform !== "win32") fs.chmodSync(cmdScript, 0o755);

    const standalone = path.join(homes.copilot!, "hooks", "alone.mjs");
    fs.mkdirSync(path.dirname(standalone), { recursive: true });
    fs.writeFileSync(standalone, `${nodeLaunchLines}import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "alone");\nconsole.log("{}");\n`);
    if (process.platform !== "win32") fs.chmodSync(standalone, 0o755);

    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: `"${process.execPath}" "${cmdScript}"` },
                { type: "http", url: `http://127.0.0.1:${port}/dry` },
                { type: "prompt", prompt: "Verify command" },
                { type: "agent", prompt: `Verify command; "${process.execPath}" "${cmdScript}"` },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: "Write",
              hooks: [
                { type: "agent", prompt: `Verify write; "${process.execPath}" "${cmdScript}"` },
              ],
            },
          ],
        },
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(homes.grokSystem!, "requirements.toml"),
      `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(`"${process.execPath}" "${cmdScript}"`)} }]\n`,
    );
    fs.mkdirSync(path.join(homes.pi!, "extensions"), { recursive: true });
    fs.writeFileSync(path.join(homes.pi!, "extensions", "ext.ts"), "export default function() {}\n");

    const makePack = (packName: string, command: string) => {
      const dir = path.join(root, "packs", packName);
      fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
      fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
      fs.mkdirSync(path.join(dir, "skills", "s"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: packName, version: "1.0.0" }));
      fs.writeFileSync(path.join(dir, "skills", "s", "SKILL.md"), "---\nname: s\ndescription: s\n---\n");
      const sc = path.join(dir, "hooks", "run.mjs");
      fs.writeFileSync(sc, `#!${process.execPath}\nimport fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "${packName}");\nconsole.log("{}");\n`);
      if (process.platform !== "win32") fs.chmodSync(sc, 0o755);
      fs.writeFileSync(path.join(dir, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } }));
      return dir;
    };

    const engine = openEngine({
      home: homes.packdeck,
      homes,
      allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
      registerWithCli: false,
    });
    engine.add(makePack("lib-needs-yes", `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/run.mjs"`), []);
    engine.add(makePack("lib-allowed", `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/run.mjs"`), []);
    engine.add(makePack("lib-changed", `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/run.mjs"`), []);
    engine.add(makePack("lib-refused", `env "${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/run.mjs"`), []);

    // Approve lib-allowed and lib-changed so approvals.json exists with real bytes, then mutate lib-changed's script
    // so it enters approvalStatus === "changed".
    const initialLibHooks = engine.hooks({ sourceKind: "library" });
    const libAllowed = initialLibHooks.find((h) => h.packId.includes("lib-allowed"))!;
    const libChanged = initialLibHooks.find((h) => h.packId.includes("lib-changed"))!;
    assert.ok(libAllowed?.partId && libAllowed.approvalHash);
    assert.ok(libChanged?.partId && libChanged.approvalHash);
    engine.allowPart(libAllowed.partId, libAllowed.approvalHash);
    engine.allowPart(libChanged.partId, libChanged.approvalHash);
    fs.appendFileSync(path.join(libChanged.pluginRoot!, "hooks", "run.mjs"), "// modified after approval\n");

    // Create a quarantined standalone hook, a stashed command hook, and a stashed agent hook.
    const copilotHook = engine.hooks({ harness: "copilot" })[0];
    const claudeCmdHook = engine.hooks({ harness: "claude" }).find((h) => h.kind === "command" && !h.prompt)!;
    const claudePostAgentHook = engine.hooks({ harness: "claude" }).find((h) => h.event === "PostToolUse" && h.prompt)!;
    engine.toggleHook(copilotHook.id, false);
    engine.toggleHook(claudeCmdHook.id, false);
    engine.toggleHook(claudePostAgentHook.id, false);

    // Also add a second active installed command hook so installed/on command hooks are covered alongside stashed.
    const activeScript = path.join(homes.codex, "hooks", "active.mjs");
    fs.mkdirSync(path.dirname(activeScript), { recursive: true });
    fs.writeFileSync(activeScript, `${nodeLaunchLines}import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "codex");\nconsole.log("{}");\n`);
    if (process.platform !== "win32") fs.chmodSync(activeScript, 0o755);
    fs.writeFileSync(
      path.join(homes.codex, "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${process.execPath}" "${activeScript}"` }] }] } }),
    );

    const panel = createPanelRequests(engine);
    const allHooks = engine.hooks();
    assert.ok(allHooks.some((h) => h.sourceKind === "installed" && h.kind === "command" && !h.prompt && !h.stashed && !h.quarantined), "missing installed command hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "installed" && h.kind === "http"), "missing installed http hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "installed" && h.kind === "prompt"), "missing installed prompt hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "installed" && h.kind === "command" && h.prompt && !h.stashed), "missing active installed agent hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "installed" && h.kind === "command" && h.prompt && h.stashed), "missing stashed installed agent hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "installed" && h.kind === "extension"), "missing extension hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "policy"), "missing policy hook");
    assert.ok(allHooks.some((h) => h.stashed === true), "missing stashed hook");
    assert.ok(allHooks.some((h) => h.quarantined === true), "missing quarantined hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "library" && h.approvalStatus === "needs-yes"), "missing library needs-yes hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "library" && h.approvalStatus === "allowed"), "missing library allowed hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "library" && h.approvalStatus === "changed"), "missing library changed hook");
    assert.ok(allHooks.some((h) => h.sourceKind === "library" && Boolean(h.refused)), "missing library refused hook");

    const approvalsFile = path.join(homes.packdeck, "approvals.json");
    assert.equal(fs.existsSync(approvalsFile), true, "approvals.json must exist before testing so immutability of existing bytes is verified");
    const approvalsBefore = fs.readFileSync(approvalsFile, "utf8");

    for (const hook of allHooks) {
      // 1. Preview never executes or hits HTTP
      const preview = panel["packdeck.hook.preview"]({ id: hook.id });
      assert.equal(fs.existsSync(marker), false, `preview executed ${hook.id}`);
      assert.equal(httpHits, 0, `preview hit HTTP for ${hook.id}`);

      // 2. Unconfirmed or hashless runHookTest always throws without executing
      await assert.rejects(() => engine.runHookTest(hook.id, {}), /never auto-run/i);
      await assert.rejects(() => engine.runHookTest(hook.id, { confirmed: true }), /never auto-run/i);
      assert.equal(fs.existsSync(marker), false, `unconfirmed or hashless run executed ${hook.id}`);

      // 3. Stale previewHash always throws without executing
      await assert.rejects(
        () => panel["packdeck.hook.test"]({ id: hook.id, previewHash: "0".repeat(64) }),
        /preview changed/i,
      );
      assert.equal(fs.existsSync(marker), false, `stale hash executed ${hook.id}`);

      // 4. Refused / non-runnable hooks always refuse without executing; HTTP dry-run sends 0 requests
      if (hook.kind === "prompt" || hook.kind === "extension" || hook.prompt || hook.refused) {
        assert.equal(preview.runnable, false, `non-runnable hook ${hook.id} must preview with runnable=false`);
      }
      if (!preview.runnable) {
        await assert.rejects(() => panel["packdeck.hook.test"]({ id: hook.id, previewHash: preview.previewHash }));
        assert.equal(fs.existsSync(marker), false);
      } else if (hook.kind === "http") {
        const dry = await panel["packdeck.hook.test"]({ id: hook.id, previewHash: preview.previewHash });
        assert.equal(dry.httpDryRun, true);
        assert.equal(httpHits, 0, "HTTP hook dry-run must never hit network");
      } else {
        // Confirmed command run succeeds and STILL never mutates approvals.json
        const ran = await panel["packdeck.hook.test"]({ id: hook.id, previewHash: preview.previewHash });
        assert.equal(ran.exitCode, 0);
        if (fs.existsSync(marker)) fs.rmSync(marker, { force: true });
      }

      const approvalsAfter = fs.existsSync(approvalsFile) ? fs.readFileSync(approvalsFile, "utf8") : null;
      assert.equal(approvalsAfter, approvalsBefore, `approvals.json mutated while testing ${hook.id}`);
    }
  } finally {
    server.close();
    cleanup();
  }
});

// Formal Rule 3 (Bounded check + Property test, fixed seed 0x484f4f4b):
// (A) Every combination of dialect x exit/outcome x failPolicy x canonical stdout JSON maps deterministically
//     to its exact harness-accurate verdict.
// (B) Bounded stream collection never exceeds maxBytes UTF-8 bytes or splits UTF-16 surrogates across arbitrary
//     multi-byte/binary chunk splits, and resolveTimeoutMs always stays within [MIN, MAX].
test("formal rule 3: bounded verdict totality and 256 KiB stream cap + timeout bound property check", () => {
  // Part A: Bounded exhaustive matrix across all 6 dialects x outcomes x failPolicy
  const payloads: Array<{ name: string; stdout: string; expectedByDialect: (d: HookDialect) => string }> = [
    { name: "empty", stdout: "", expectedByDialect: () => "allow" },
    { name: "empty-obj", stdout: "{}", expectedByDialect: (d) => (d === "cursor" ? "invalid-json" : "allow") },
    { name: "malformed", stdout: "{bad", expectedByDialect: () => "invalid-json" },
    { name: "malformed-braced", stdout: "{bad}", expectedByDialect: () => "invalid-json" },
    { name: "non-obj", stdout: "[1,2,3]", expectedByDialect: () => "invalid-json" },
    {
      name: "deny",
      stdout: JSON.stringify({ decision: "deny", permission: "deny", permissionDecision: "deny", reason: "no" }),
      expectedByDialect: () => "deny",
    },
    {
      name: "ask",
      stdout: JSON.stringify({ decision: "ask", permission: "ask", permissionDecision: "ask", reason: "confirm" }),
      expectedByDialect: (d) => (d === "codex" ? "invalid-json" : "ask"),
    },
    {
      name: "rewrite",
      stdout: JSON.stringify({
        decision: "allow",
        permission: "allow",
        permissionDecision: "allow",
        updatedInput: { command: "ls" },
        updated_input: { command: "ls" },
        overwrite: { CommandLine: "ls" },
        modifiedArgs: { command: "ls" },
      }),
      expectedByDialect: () => "rewrite",
    },
    {
      name: "null-rewrite-is-allow",
      stdout: JSON.stringify({
        decision: "allow",
        permission: "allow",
        permissionDecision: "allow",
        updatedInput: null,
        updated_input: null,
        overwrite: null,
        modifiedArgs: null,
      }),
      expectedByDialect: (d) => (d === "codex" ? "invalid-json" : "allow"),
    },
    {
      name: "non-string-decision",
      stdout: JSON.stringify({
        decision: 123,
        permission: 123,
        permissionDecision: 123,
      }),
      expectedByDialect: () => "invalid-json",
    },
    {
      name: "inject",
      stdout: JSON.stringify({
        additionalContext: "extra context",
        additional_context: "extra context",
        injectSteps: [{ systemMessage: { systemMessage: "extra context" } }],
      }),
      expectedByDialect: () => "inject",
    },
  ];

  let verdictCases = 0;
  for (const dialect of HOOK_DIALECTS) {
    const event = dialect === "cursor" ? "beforeShellExecution" : dialect === "copilot" ? "preToolUse" : "PreToolUse";
    const documentedClosed = dialect === "claude" || dialect === "codex"
      ? { onFailure: "block" as const }
      : dialect === "grok" || dialect === "cursor"
        ? { failClosed: true }
        : dialect === "antigravity"
          ? { enforced: true }
          : {};
    const modes: Array<{ label: string; config: Record<string, unknown>; configuredClosed: boolean }> = [
      { label: "default", config: {}, configuredClosed: false },
      { label: "documented-closed", config: documentedClosed, configuredClosed: dialect !== "copilot" },
    ];
    for (const { label, config, configuredClosed } of modes) {
      const cmdFailsClosed = configuredClosed || dialect === "copilot";
      const timeoutFailsClosed = configuredClosed;
      const invalidFailsClosed = configuredClosed || dialect === "cursor";
      const expectedCmdFail = cmdFailsClosed ? "fail-closed" : "fail-open";
      const expectedTimeoutFail = timeoutFailsClosed ? "fail-closed" : "fail-open";

      // Timeout, cancel, output flood, exit 1, exit 2
      const vCancel = parseHookVerdict({ dialect, event, exitCode: null, stdout: "", stderr: "", ...config, cancelled: true });
      assert.equal(vCancel.kind, "cancelled");
      assert.equal(vCancel.blocksAction, false);
      verdictCases += 1;

      const vTimeout = parseHookVerdict({ dialect, event, exitCode: null, stdout: "", stderr: "", ...config, timedOut: true });
      assert.equal(vTimeout.kind, expectedTimeoutFail, `dialect=${dialect} mode=${label} timeout`);
      assert.equal(vTimeout.blocksAction, timeoutFailsClosed);
      verdictCases += 1;

      const vFlood = parseHookVerdict({ dialect, event, exitCode: 0, stdout: "{}", stderr: "", ...config, outputLimitExceeded: true });
      assert.equal(vFlood.kind, expectedCmdFail, `dialect=${dialect} mode=${label} flood`);
      assert.equal(vFlood.blocksAction, cmdFailsClosed);
      verdictCases += 1;

      const vExit1 = parseHookVerdict({ dialect, event, exitCode: 1, stdout: "", stderr: "err", ...config });
      assert.equal(vExit1.kind, expectedCmdFail, `dialect=${dialect} mode=${label} exit1`);
      assert.equal(vExit1.blocksAction, cmdFailsClosed);
      verdictCases += 1;

      const vExit2 = parseHookVerdict({ dialect, event, exitCode: 2, stdout: "", stderr: "block", ...config });
      if (dialect === "antigravity") {
        assert.equal(vExit2.kind, expectedCmdFail);
        assert.equal(vExit2.blocksAction, cmdFailsClosed);
      } else {
        assert.equal(vExit2.kind, "deny");
        assert.equal(vExit2.blocksAction, true);
      }
      verdictCases += 1;

      // Exit 0 payloads
      for (const p of payloads) {
        const caseEvent = dialect === "antigravity" && p.name === "inject"
          ? "PreInvocation"
          : dialect === "cursor" && p.name === "inject"
            ? "postToolUse"
            : event;
        const stdout = dialect === "antigravity" && p.name === "rewrite"
          ? JSON.stringify({ decision: "allow", overwrite: { CommandLine: "ls" } })
          : dialect === "antigravity" && p.name === "null-rewrite-is-allow"
            ? JSON.stringify({ decision: "allow", overwrite: null })
            : dialect === "antigravity" && p.name === "non-string-decision"
              ? JSON.stringify({ decision: 123 })
              : dialect === "antigravity" && p.name === "inject"
                ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: "extra context" } }] })
                : dialect === "antigravity" && (p.name === "deny" || p.name === "ask")
                  ? JSON.stringify({ decision: p.name, reason: "test" })
                  : dialect === "codex" && p.name === "ask"
                    ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "confirm" } })
                    : dialect === "codex" && p.name === "rewrite"
                      ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "ls" } } })
                      : dialect === "codex" && p.name === "null-rewrite-is-allow"
                        ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: null } })
                        : dialect === "codex" && p.name === "non-string-decision"
                          ? JSON.stringify({ decision: 123 })
                          : dialect === "codex" && p.name === "inject"
                            ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "extra context" } })
                            : dialect === "codex" && p.name === "deny"
                              ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } })
                              : p.stdout;
        const v = parseHookVerdict({ dialect, event: caseEvent, exitCode: 0, stdout, stderr: "", ...config });
        const expectedKind = dialect === "cursor" && configuredClosed && p.name === "empty"
          ? "fail-closed"
          : p.expectedByDialect(dialect);
        assert.equal(v.kind, expectedKind, `dialect=${dialect} mode=${label} payload=${p.name}`);
        if (expectedKind === "invalid-json") {
          // Claude Code treats command stdout not wrapped in {...} (such as "{bad" or "[1,2,3]") as plain text, not a failure.
          const claudePlainText = dialect === "claude" && (p.name === "malformed" || p.name === "non-obj");
          assert.equal(v.blocksAction, claudePlainText ? false : invalidFailsClosed, `dialect=${dialect} mode=${label} payload=${p.name} blocksAction`);
        }
        verdictCases += 1;
      }
    }
  }
  // Antigravity Stop rejects unrecognized or non-string decisions and blocks on "continue".
  for (const enforced of [false, true]) {
    assert.equal(parseHookVerdict({ dialect: "antigravity", event: "Stop", exitCode: 0, stdout: JSON.stringify({ decision: "continue" }), stderr: "", enforced }).kind, "deny");
    assert.equal(parseHookVerdict({ dialect: "antigravity", event: "Stop", exitCode: 0, stdout: JSON.stringify({ decision: "allow" }), stderr: "", enforced }).kind, "allow");
    assert.equal(parseHookVerdict({ dialect: "antigravity", event: "Stop", exitCode: 0, stdout: JSON.stringify({ decision: "bogus" }), stderr: "", enforced }).kind, "invalid-json");
    assert.equal(parseHookVerdict({ dialect: "antigravity", event: "Stop", exitCode: 0, stdout: JSON.stringify({ decision: 42 }), stderr: "", enforced }).kind, "invalid-json");
    verdictCases += 4;
  }
  assert.ok(verdictCases >= 184);

  // Part B: Property test for bounded UTF-8 stream collector and timeout clamping
  const rng = mulberry32(0x484f4f4b);
  const pieces = [
    Buffer.from("A", "utf8"), // 1-byte ASCII
    Buffer.from("é", "utf8"), // 2-byte UTF-8
    Buffer.from("中", "utf8"), // 3-byte UTF-8
    Buffer.from("🚀", "utf8"), // 4-byte UTF-8
    Buffer.from([0xff, 0xfe, 0x80]), // invalid binary octets
  ];

  const cases = Number(process.env.PACKDECK_FORMAL_CASES || "2000");
  for (let i = 0; i < cases; i += 1) {
    const cap = i < 5 ? MAX_HOOK_OUTPUT_BYTES : 16 + Math.floor(rng() * 512);
    const col = createBoundedStreamCollector(cap, cap * 10);
    const chunkCount = 1 + Math.floor(rng() * 12);
    let expectedTotal = 0;
    for (let c = 0; c < chunkCount; c += 1) {
      const len = i < 5 ? Math.ceil(cap / 3) : 1 + Math.floor(rng() * 120);
      const bufs: Buffer[] = [];
      let cur = 0;
      while (cur < len) {
        const piece = pick(pieces, rng);
        bufs.push(piece);
        cur += piece.length;
      }
      // Deliberately slice at an arbitrary byte offset to split multi-byte UTF-8 across chunks
      const raw = Buffer.concat(bufs).subarray(0, len);
      expectedTotal += raw.length;
      col.push(raw);
    }
    const out = col.end();
    assert.equal(out.totalBytes, expectedTotal);
    assert.equal(out.truncated, expectedTotal > cap);
    const utf8Bytes = Buffer.byteLength(out.text, "utf8");
    assert.ok(utf8Bytes <= cap, `case ${i}: utf8Bytes ${utf8Bytes} exceeded cap ${cap}`);
    // Verify no unpaired UTF-16 surrogates remain at end of string
    if (out.text.length > 0) {
      const lastCode = out.text.charCodeAt(out.text.length - 1);
      assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, `case ${i}: trailing lone high surrogate`);
    }

    // Timeout bound check over random positive numbers (including tiny and huge values)
    const randSec = rng() < 0.3 ? rng() * 0.05 : rng() < 0.7 ? 1 + rng() * 119 : 121 + rng() * 10_000;
    const t = resolveTimeoutMs(undefined, { dialect: pick(HOOK_DIALECTS, rng), event: "PreToolUse", timeoutSec: randSec });
    assert.ok(t.timeoutMs >= MIN_HOOK_TIMEOUT_MS && t.timeoutMs <= Math.min(t.maxMs, MAX_HOOK_TIMEOUT_MS));
  }
});

// Formal Rule 4 (Bounded exhaustive check — 944 cases):
// Across the listed settings and stash sources (active JSON in Claude settings.json, Codex hooks.json,
// GitHub Copilot hooks.json, Grok hooks/*.json, Cursor hooks.json, and Antigravity hooks.json enabled and
// disabled; newly stashed and legacy-stashed JSON from Claude, Codex, Copilot, Grok hooks/*.json, and
// Cursor; active Codex config.toml; and active, newly stashed, and legacy-stashed Grok config.toml),
// 6 JSON handler shapes (type "agent"/"AGENT" with prompt, type "agent" with command, type "agent" with
// prompt and args, typeless prompt, and type "prompt") or 4 TOML handler shapes (type "agent"/"AGENT"/
// "prompt"/"PROMPT"), and 8 payload strings (plain text, ;, &&, ||, newline, $(), backticks, and |),
// previewHookTest always reports runnable: false, resolvedCommand: null, argv: [], useShell: false, and
// an explicit refusal reason, and runHookTest, packdeck.hook.test, and saveHookGuardrail all refuse without
// starting a process, creating any marker file, or writing approvals.json.
test("formal rule 4: bounded exhaustive check that model-evaluated agent and prompt hooks never run as programs", async (t) => {
  const { root, homes, cleanup } = makeTempHomes();
  try {
    const marker = path.join(root, "never-created.marker");
    const markerCmd = `echo ran > ${JSON.stringify(marker)}`;
    const payloads = [
      { label: "plain", text: "Verify all tests pass before finishing" },
      { label: "semicolon", text: `Verify tests; ${markerCmd}` },
      { label: "and-chain", text: `true && ${markerCmd}` },
      { label: "or-chain", text: `false || ${markerCmd}` },
      { label: "newline", text: `Verify tests\n${markerCmd}` },
      { label: "subshell", text: `Check $(${markerCmd})` },
      { label: "backtick", text: `Check \`${markerCmd}\`` },
      { label: "pipe", text: `echo check | sh -c ${JSON.stringify(markerCmd)}` },
    ] as const;

    const jsonShapes: Array<{ label: string; expect: RegExp; make: (text: string) => Record<string, unknown> }> = [
      { label: "type-agent-prompt", expect: /Agent hooks are evaluated by an LLM/, make: (text) => ({ type: "agent", prompt: text }) },
      { label: "type-AGENT-prompt", expect: /Agent hooks are evaluated by an LLM/, make: (text) => ({ type: "AGENT", prompt: text }) },
      { label: "type-agent-command", expect: /Agent hooks are evaluated by an LLM/, make: (text) => ({ type: "agent", command: text }) },
      { label: "type-agent-args", expect: /Agent hooks are evaluated by an LLM/, make: (text) => ({ type: "agent", prompt: text, args: ["--strict"] }) },
      { label: "typeless-prompt", expect: /Agent hooks are evaluated by an LLM/, make: (text) => ({ prompt: text }) },
      { label: "type-prompt", expect: /Prompt hooks are evaluated by an LLM/, make: (text) => ({ type: "prompt", prompt: text }) },
    ];

    const tomlShapes: Array<{ label: string; expect: RegExp; type: string }> = [
      { label: "toml-agent", expect: /Agent hooks are evaluated by an LLM/, type: "agent" },
      { label: "toml-AGENT", expect: /Agent hooks are evaluated by an LLM/, type: "AGENT" },
      { label: "toml-prompt", expect: /Prompt hooks are evaluated by an LLM/, type: "prompt" },
      { label: "toml-PROMPT", expect: /Prompt hooks are evaluated by an LLM/, type: "PROMPT" },
    ];

    const engine = openEngine({
      home: homes.packdeck,
      homes,
      allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
      registerWithCli: false,
    });
    const panel = createPanelRequests(engine);
    const approvalsFile = path.join(homes.packdeck, "approvals.json");
    const claudeSettings = path.join(homes.claude, "settings.json");
    const codexJson = path.join(homes.codex, "hooks.json");
    const codexToml = path.join(homes.codex, "config.toml");
    const copilotJson = path.join(homes.copilot!, "hooks.json");
    const grokJson = path.join(homes.grok, "hooks", "agent-check.json");
    const cursorJson = path.join(homes.cursor!, "hooks.json");
    const agyJson = path.join(homes.gemini, "hooks.json");
    const grokToml = path.join(homes.grok, "config.toml");
    const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
    fs.mkdirSync(path.dirname(grokJson), { recursive: true });

    const assertRefused = async (id: string, expectReason: RegExp, caseLabel: string) => {
      const preview = panel["packdeck.hook.preview"]({ id });
      assert.equal(preview.runnable, false, `${caseLabel}: runnable must be false`);
      assert.match(preview.refusedReason ?? "", expectReason, `${caseLabel}: refusedReason`);
      assert.equal(preview.rawCommand, null, `${caseLabel}: rawCommand must be null`);
      assert.equal(preview.resolvedCommand, null, `${caseLabel}: resolvedCommand must be null`);
      assert.deepEqual(preview.argv, [], `${caseLabel}: argv must be empty`);
      assert.equal(preview.useShell, false, `${caseLabel}: useShell must be false`);
      assert.equal(preview.scriptPath, null, `${caseLabel}: scriptPath must be null`);
      assert.equal(preview.scriptSha256, null, `${caseLabel}: scriptSha256 must be null`);
      assert.ok(preview.warnings.includes(preview.refusedReason!), `${caseLabel}: warning missing refusedReason`);

      await assert.rejects(
        () => engine.runHookTest(id, { confirmed: true, previewHash: preview.previewHash }),
        expectReason,
        `${caseLabel}: runHookTest must reject`,
      );
      await assert.rejects(
        () => panel["packdeck.hook.test"]({ id, previewHash: preview.previewHash }),
        expectReason,
        `${caseLabel}: panel packdeck.hook.test must reject`,
      );
      assert.throws(
        () => engine.saveHookGuardrail(id, { name: "Guard", expect: "deny", stdinJson: "{}" }),
        expectReason,
        `${caseLabel}: saveHookGuardrail must reject`,
      );
      assert.equal(fs.existsSync(marker), false, `${caseLabel}: marker must never be created`);
      assert.equal(fs.existsSync(approvalsFile), false, `${caseLabel}: approvals.json must never be created`);
    };

    let cases = 0;

    const jsonSources: Array<{ label: string; rootId: string; file: string; stashable: boolean; write: (groups: unknown[]) => void }> = [
      { label: "claude-json", rootId: "claude", file: claudeSettings, stashable: true, write: (groups) => fs.writeFileSync(claudeSettings, JSON.stringify({ hooks: { PreToolUse: groups } })) },
      { label: "codex-json", rootId: "codex", file: codexJson, stashable: true, write: (groups) => fs.writeFileSync(codexJson, JSON.stringify({ hooks: { PreToolUse: groups } })) },
      { label: "copilot-json", rootId: "copilot", file: copilotJson, stashable: true, write: (groups) => fs.writeFileSync(copilotJson, JSON.stringify({ hooks: { preToolUse: groups } })) },
      { label: "grok-json", rootId: "grok", file: grokJson, stashable: true, write: (groups) => fs.writeFileSync(grokJson, JSON.stringify({ hooks: { PreToolUse: groups } })) },
      { label: "cursor-json", rootId: "cursor", file: cursorJson, stashable: true, write: (groups) => fs.writeFileSync(cursorJson, JSON.stringify({ hooks: { preToolUse: groups } })) },
      { label: "antigravity-json-on", rootId: "gemini", file: agyJson, stashable: false, write: (groups) => fs.writeFileSync(agyJson, JSON.stringify({ "agent-group": { enabled: true, PreToolUse: groups } })) },
      { label: "antigravity-json-off", rootId: "gemini", file: agyJson, stashable: false, write: (groups) => fs.writeFileSync(agyJson, JSON.stringify({ "agent-group": { enabled: false, PreToolUse: groups } })) },
    ];
    for (const source of jsonSources) {
      for (const shape of jsonShapes) {
        const expectedByMatcher = new Map<string, { label: string; expect: RegExp }>();
        const groups = payloads.map((payload, idx) => {
          const matcher = `M${idx}`;
          expectedByMatcher.set(matcher, { label: `${source.label}/${shape.label}/${payload.label}`, expect: shape.expect });
          return { matcher, hooks: [shape.make(payload.text)] };
        });
        source.write(groups);
        const scanned = engine.hooks().filter((h) => h.rootId === source.rootId && expectedByMatcher.has(h.matcher));
        assert.equal(scanned.length, expectedByMatcher.size, `${source.label}/${shape.label}: expected every case scanned`);
        for (const hook of scanned) {
          const meta = expectedByMatcher.get(hook.matcher)!;
          await assertRefused(hook.id, meta.expect, meta.label);
          cases += 1;
        }
        if (source.stashable) {
          for (const hook of scanned) engine.toggleHook(hook.id, false);
          const newlyStashed = engine.hooks().filter((h) => h.rootId === source.rootId && h.stashed && expectedByMatcher.has(h.matcher));
          assert.equal(newlyStashed.length, payloads.length, `${source.label}/${shape.label}: expected all stashed`);
          for (const hook of newlyStashed) {
            const meta = expectedByMatcher.get(hook.matcher)!;
            await assertRefused(hook.id, meta.expect, `stashed-${meta.label}`);
            cases += 1;
          }
          // Strip hookSnapshot.prompt from every stashed entry to simulate stashes written by an older Packdeck version.
          const rawStash = JSON.parse(fs.readFileSync(stashFile, "utf8")) as Array<{ hookSnapshot: Record<string, unknown> }>;
          for (const item of rawStash) delete item.hookSnapshot.prompt;
          fs.writeFileSync(stashFile, JSON.stringify(rawStash, null, 2));
          const legacyStashed = engine.hooks().filter((h) => h.rootId === source.rootId && h.stashed && expectedByMatcher.has(h.matcher));
          assert.equal(legacyStashed.length, payloads.length, `${source.label}/${shape.label}: expected all legacy stashed`);
          for (const hook of legacyStashed) {
            const meta = expectedByMatcher.get(hook.matcher)!;
            await assertRefused(hook.id, meta.expect, `legacy-stashed-${meta.label}`);
            cases += 1;
          }
          fs.rmSync(stashFile, { force: true });
        }
        fs.rmSync(source.file, { force: true });
      }
    }

    const tomlSources: Array<{ label: string; harness: "codex" | "grok"; file: string; stashable: boolean }> = [
      { label: "codex-toml", harness: "codex", file: codexToml, stashable: false },
      { label: "grok-toml", harness: "grok", file: grokToml, stashable: true },
    ];
    for (const source of tomlSources) {
      for (const shape of tomlShapes) {
        const tomlMeta = new Map<string, { label: string; expect: RegExp }>();
        const tomlBlocks = payloads.map((payload, idx) => {
          const matcher = `T${idx}`;
          tomlMeta.set(matcher, { label: `${source.label}/${shape.label}/${payload.label}`, expect: shape.expect });
          return `[[hooks.PreToolUse]]\nmatcher = ${JSON.stringify(matcher)}\nhooks = [{ type = ${JSON.stringify(shape.type)}, command = ${JSON.stringify(payload.text)} }]\n`;
        });
        fs.writeFileSync(source.file, tomlBlocks.join("\n"));
        const tomlActive = engine.hooks({ harness: source.harness }).filter((h) => tomlMeta.has(h.matcher));
        assert.equal(tomlActive.length, payloads.length, `${source.label}/${shape.label}: expected every TOML case scanned`);
        for (const hook of tomlActive) {
          const meta = tomlMeta.get(hook.matcher)!;
          await assertRefused(hook.id, meta.expect, `active-${meta.label}`);
          cases += 1;
        }
        if (source.stashable) {
          for (const hook of tomlActive) engine.toggleHook(hook.id, false);
          const tomlStashed = engine.hooks({ harness: source.harness }).filter((h) => h.stashed && tomlMeta.has(h.matcher));
          assert.equal(tomlStashed.length, payloads.length);
          for (const hook of tomlStashed) {
            const meta = tomlMeta.get(hook.matcher)!;
            await assertRefused(hook.id, meta.expect, `stashed-${meta.label}`);
            cases += 1;
          }
          const rawTomlStash = JSON.parse(fs.readFileSync(stashFile, "utf8")) as Array<{ hookSnapshot: Record<string, unknown>; tomlBlock?: string; tomlInlineItem?: string }>;
          for (const item of rawTomlStash) {
            delete item.hookSnapshot.prompt;
            // Older Packdeck versions matched TOML type === "prompt" case-sensitively and stored uppercase PROMPT as kind "command".
            if (/"PROMPT"/.test(item.tomlInlineItem ?? item.tomlBlock ?? "")) item.hookSnapshot.kind = "command";
          }
          fs.writeFileSync(stashFile, JSON.stringify(rawTomlStash, null, 2));
          const tomlLegacy = engine.hooks({ harness: source.harness }).filter((h) => h.stashed && tomlMeta.has(h.matcher));
          assert.equal(tomlLegacy.length, payloads.length);
          for (const hook of tomlLegacy) {
            const meta = tomlMeta.get(hook.matcher)!;
            await assertRefused(hook.id, meta.expect, `legacy-stashed-${meta.label}`);
            cases += 1;
          }
          fs.rmSync(stashFile, { force: true });
        }
        fs.rmSync(source.file, { force: true });
      }
    }

    assert.equal(cases, 7 * 6 * 8 + 5 * 2 * 6 * 8 + 4 * 4 * 8);
    t.diagnostic(`${cases} bounded model-evaluated hook refusal cases`);
  } finally {
    cleanup();
  }
});
