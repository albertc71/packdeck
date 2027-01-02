import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { startsProgram } from "../src/ai-programs.ts";
import { loadApprovals } from "../src/approvals.ts";
import { needsShellExecution } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import {
  buildHookStdinPreset,
  buildWindowsJobCommandLine,
  HOOK_DIALECTS,
  isBlockedMetadataHost,
  MAX_HOOK_OUTPUT_BYTES,
  parseHookVerdict,
  scrubHookEnv,
} from "../src/hook-runner.ts";
import { DEFAULT_HOOK_TIMEOUT_MS, MAX_HOOK_TIMEOUT_MS, resolveTimeoutMs } from "../src/hook-timeouts.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";
import { nodeLaunchLines } from "./hook-stand-ins.ts";
import { plainFolder } from "./scratch-folder.ts";

function makeTempEnv(): { root: string; homes: Homes; env: NodeJS.ProcessEnv; cleanup: () => void } {
  const root = plainFolder("packdeck-hook-runner-");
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
    PACKDECK_GROK_SYSTEM_DIR: grokSystem,
    PACKDECK_PI_HOME: homes.pi!,
    PACKDECK_COPILOT_HOME: homes.copilot!,
    PACKDECK_KIMI_HOME: homes.kimi!,
    PACKDECK_KIMI_CODE_HOME: homes.kimiCode!,
    PACKDECK_OPENCODE_HOME: homes.opencode!,
    PACKDECK_CURSOR_HOME: homes.cursor!,
    PACKDECK_AGENTS_HOME: homes.agents!,
    PACKDECK_REGISTER_CLI: "0",
    // Synthetic secrets to verify default scrubbing and zero preview leakage.
    OPENAI_API_KEY: "sk-test-openai-secret-val",
    GITHUB_TOKEN: "ghp_test_github_token_val",
    AWS_SECRET_ACCESS_KEY: "aws-secret-test-val",
    GROK_AUTH_TOKEN: "grok-auth-secret-val",
    DB_PASSWORD: "db-password-secret-val",
    SAFE_HOOK_LABEL: "visible-safe-value",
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

function openTestEngine(homes: Homes, env?: NodeJS.ProcessEnv) {
  return openEngine({
    home: homes.packdeck,
    homes,
    crewEnv: env,
    allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
    registerWithCli: false,
  });
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [path.resolve("src/bin.js"), ...args], {
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
}

function writeExecutableScript(filePath: string, body: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body, "utf8");
  if (process.platform !== "win32") fs.chmodSync(filePath, 0o755);
}

function createLibraryPack(root: string, name: string, scriptBody: string, hookCommand = "${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs", extraHookFields: Record<string, unknown> = {}): string {
  const dir = path.join(root, "sources", name);
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills", "demo"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name, description: "Hook test pack", version: "1.0.0", author: { name: "Tester" } }, null, 2),
  );
  fs.writeFileSync(path.join(dir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\nBody\n");
  writeExecutableScript(path.join(dir, "hooks", "guard.mjs"), scriptBody);
  fs.writeFileSync(
    path.join(dir, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: hookCommand, ...extraHookFields }],
          },
        ],
      },
    }, null, 2),
  );
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8").trim();
      if (content) return content;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test("never auto-runs on preview or CLI without --run, expands plugin roots, scrubs secrets, and detects stale previewHash", async () => {
  const { root, homes, env, cleanup } = makeTempEnv();
  try {
    const markerFile = path.join(root, "should-not-exist.txt");
    const scriptPath = path.join(homes.claude, "hooks", "sentinel.mjs");
    writeExecutableScript(
      scriptPath,
      `#!${process.execPath}\nimport fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(markerFile)}, "EXECUTED");\nconsole.log(JSON.stringify({ decision: "allow" }));\n`,
    );
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          // Quoted because a program path can hold a space, as Node's does under Program Files on Windows, and an
          // unquoted space splits it into two words.
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${process.execPath}" "${scriptPath}"`, timeout: 15 }] }],
        },
      }, null, 2),
    );

    // Library pack with ${CLAUDE_PLUGIN_ROOT} and a second refused library pack (wrapper `env`)
    const libPack = createLibraryPack(
      root,
      "my hook pack",
      `#!${process.execPath}\nimport fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(markerFile)}, "LIB_EXECUTED");\nconsole.log("{}");\n`,
      `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"`,
    );
    const refusedPack = createLibraryPack(
      root,
      "bad-wrapper",
      `#!${process.execPath}\nconsole.log("{}");\n`,
      `env "${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"`,
    );

    const engine = openTestEngine(homes, env);
    engine.add(libPack, []);
    engine.add(refusedPack, []);
    const panel = createPanelRequests(engine);

    const allHooks = engine.hooks();
    const claudeHook = allHooks.find((h) => h.rootId === "claude")!;
    const libHook = allHooks.find((h) => h.sourceKind === "library" && !h.refused)!;
    const badHook = allHooks.find((h) => h.sourceKind === "library" && Boolean(h.refused))!;
    assert.ok(claudeHook && libHook && badHook);

    // 1. Panel preview across all 6 dialects never executes sentinel script
    for (const dialect of HOOK_DIALECTS) {
      const preview = panel["packdeck.hook.preview"]({ id: claudeHook.id, dialect });
      assert.equal(preview.runnable, true);
      assert.equal(preview.dialect, dialect);
      assert.equal(preview.cwdMode, "scratch");
      assert.ok(preview.cwd.includes(path.join(homes.packdeck, "tmp", "hook-test-")));
      assert.equal(preview.stdinValidJson, true);
      assert.match(preview.previewHash, /^[0-9a-f]{64}$/);
      assert.ok(preview.env.stripped.includes("OPENAI_API_KEY"));
      assert.ok(preview.env.stripped.includes("GITHUB_TOKEN"));
      assert.ok(preview.env.stripped.includes("AWS_SECRET_ACCESS_KEY"));
      assert.ok(preview.env.stripped.includes("GROK_AUTH_TOKEN"));
      assert.ok(preview.env.stripped.includes("DB_PASSWORD"));
      assert.ok(preview.env.kept.some((e) => e.name === "SAFE_HOOK_LABEL" && e.value === "visible-safe-value"));
      const serialized = JSON.stringify(preview);
      for (const secret of ["sk-test-openai-secret-val", "ghp_test_github_token_val", "aws-secret-test-val", "grok-auth-secret-val", "db-password-secret-val"]) {
        assert.equal(serialized.includes(secret), false, `preview leaked secret ${secret}`);
      }
    }

    // 2. Library hook preview expands ${CLAUDE_PLUGIN_ROOT} cleanly (even with spaces in pack name)
    const libPreview = panel["packdeck.hook.preview"]({ id: libHook.id });
    assert.equal(libPreview.runnable, true);
    assert.ok(libPreview.pluginRoot);
    assert.ok(libPreview.expansions.some((e) => e.variable === "${CLAUDE_PLUGIN_ROOT}" && e.value === libPreview.pluginRoot));
    assert.equal(libPreview.argv.some((a) => a.includes("${CLAUDE_PLUGIN_ROOT}")), false);
    // The root is put in as the command spells it, so on Windows the script's path mixes separators, which Windows reads alike.
    assert.ok(libPreview.argv.some((a) => path.resolve(a) === path.join(libPreview.pluginRoot!, "hooks", "guard.mjs")));
    assert.ok(libPreview.warnings.some((w) => /approvals\.json/i.test(w)));

    // 3. Refused library hook is previewable with runnable=false and refused by runHookTest
    const badPreview = panel["packdeck.hook.preview"]({ id: badHook.id });
    assert.equal(badPreview.runnable, false);
    assert.ok(badPreview.refusedReason);
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: badHook.id, previewHash: badPreview.previewHash }),
      /refuses to execute/i,
    );

    // 4. Bare CLI `packdeck hooks test <id>` (no --run) previews ONLY and never executes;
    //    `--run` without `--preview-hash` is refused without executing.
    const cliPreview = runCli(["hooks", "test", claudeHook.id, "--json"], env);
    assert.equal(cliPreview.status, 0, cliPreview.stderr);
    const cliParsed = JSON.parse(cliPreview.stdout);
    assert.equal(cliParsed.hook.id, claudeHook.id);
    assert.match(cliParsed.previewHash, /^[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(markerFile), false, "preview must never execute hook script");

    const cliRunNoHash = runCli(["hooks", "test", claudeHook.id, "--run"], env);
    assert.notEqual(cliRunNoHash.status, 0);
    assert.match(cliRunNoHash.stderr, /--preview-hash/i);
    assert.equal(fs.existsSync(markerFile), false, "CLI --run without --preview-hash must never execute hook script");

    // 5. Direct runHookTest without previewHash (even with confirmed: true) is refused
    await assert.rejects(() => engine.runHookTest(claudeHook.id, {}), /never auto-run/i);
    await assert.rejects(() => engine.runHookTest(claudeHook.id, { confirmed: true }), /never auto-run/i);
    await assert.rejects(() => engine.runHookTest(claudeHook.id, { confirmed: false, previewHash: cliParsed.previewHash }), /never auto-run/i);

    // 6. Panel packdeck.hook.test requires valid 64-char previewHash and catches option or script edits on disk
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: claudeHook.id, previewHash: "not-a-hash" }),
      /64-character previewHash/i,
    );
    const beforeEdit = panel["packdeck.hook.preview"]({ id: claudeHook.id });
    // Changing an option without re-previewing trips previewHash mismatch
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: claudeHook.id, previewHash: beforeEdit.previewHash, timeoutSec: 5 }),
      /preview changed/i,
    );
    // Mutating the library hook's script on disk keeps the same hook id and trips previewHash mismatch
    const libScriptOnDisk = path.join(libPreview.pluginRoot!, "hooks", "guard.mjs");
    fs.appendFileSync(libScriptOnDisk, "// mutated after preview\n");
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: libHook.id, previewHash: libPreview.previewHash }),
      /preview changed/i,
    );
    // Mutating the inline hook's script shifts its content-addressed id so the old id is refused too
    fs.appendFileSync(scriptPath, "// mutated after preview\n");
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: claudeHook.id, previewHash: beforeEdit.previewHash }),
      /no hook found|preview changed/i,
    );

    assert.equal(fs.existsSync(markerFile), false, "marker file must still not exist after all previews/refusals");
    assert.equal(fs.existsSync(path.join(homes.packdeck, "approvals.json")), false, "approvals.json must never be written");
  } finally {
    cleanup();
  }
});

test("executes hooks in disposable scratch workspace with env scrubbing, opt-in, scratch diff, cleanup, custom folder warning, and zero approvals.json writes", async () => {
  const { root, homes, env, cleanup } = makeTempEnv();
  try {
    const inspectScript = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const stdin = fs.readFileSync(0, "utf8");
const payload = JSON.parse(stdin);
fs.writeFileSync(path.join(process.cwd(), "created.txt"), "line1\\nline2\\n", "utf8");
fs.mkdirSync(path.join(process.cwd(), "empty-dir"), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
console.log(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: payload.hook_event_name || "PreToolUse",
    permissionDecision: "allow",
    additionalContext: JSON.stringify({
      cwd: process.cwd(),
      payloadCwd: payload.cwd,
      hasOpenAi: process.env.OPENAI_API_KEY !== undefined,
      githubToken: process.env.GITHUB_TOKEN ?? null,
      safeLabel: process.env.SAFE_HOOK_LABEL ?? null,
      pluginRoot: process.env.CLAUDE_PLUGIN_ROOT ?? null,
      hookTestFlag: process.env.PACKDECK_HOOK_TEST ?? null,
      extraFlag: process.env.CUSTOM_EXTRA ?? null,
    }),
  },
}));
`;
    const packDir = createLibraryPack(
      root,
      "env-diff-pack",
      inspectScript,
      `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs"`,
    );
    const engine = openTestEngine(homes, env);
    engine.add(packDir, []);
    const panel = createPanelRequests(engine);
    const libHook = engine.hooks({ sourceKind: "library" })[0];
    assert.equal(libHook.approvalStatus, "needs-yes");

    // 1. Default scratch run: secrets stripped, scratch diff captured, scratch dir cleaned up, approvals.json untouched
    const p1 = panel["packdeck.hook.preview"]({ id: libHook.id, extraEnv: { CUSTOM_EXTRA: "hello" } });
    const r1 = await panel["packdeck.hook.test"]({
      id: libHook.id,
      previewHash: p1.previewHash,
      extraEnv: { CUSTOM_EXTRA: "hello" },
    });
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.verdict.kind, "inject");
    assert.equal(r1.cwdMode, "scratch");
    assert.ok(r1.cwd.startsWith(path.join(homes.packdeck, "tmp", "hook-test-")));
    assert.equal(r1.scratchCleanedUp, true);
    assert.equal(fs.existsSync(r1.cwd), false, "disposable scratch workspace must be deleted after run");

    const observed = JSON.parse(String(r1.verdict.injectedContext));
    assert.equal(observed.cwd, r1.cwd);
    assert.equal(observed.payloadCwd, r1.cwd);
    assert.equal(observed.hasOpenAi, false);
    assert.equal(observed.githubToken, null);
    assert.equal(observed.safeLabel, "visible-safe-value");
    assert.equal(observed.pluginRoot, p1.pluginRoot);
    assert.equal(observed.hookTestFlag, "1");
    assert.equal(observed.extraFlag, "hello");

    // Verify scratch diff caught text file, empty dir, and binary file
    assert.equal(r1.scratchDiff.available, true);
    const createdEntry = r1.scratchDiff.changes.find((c) => c.path === "created.txt");
    assert.ok(createdEntry && createdEntry.status === "added" && createdEntry.diff?.includes("+line1"));
    assert.ok(r1.scratchDiff.changes.some((c) => c.path === "empty-dir" && c.kind === "directory"));
    assert.ok(r1.scratchDiff.changes.some((c) => c.path === "bin.dat" && c.binary === true));

    // Verify permanent approvals.json was NEVER written
    assert.equal(fs.existsSync(path.join(homes.packdeck, "approvals.json")), false);
    assert.equal(loadApprovals(homes.packdeck).length, 0);

    // 2. Explicit opt-in passes ONLY the opted-in variable while keeping other secrets stripped and redacted in preview
    const p2 = panel["packdeck.hook.preview"]({ id: libHook.id, envOptIn: ["GITHUB_TOKEN"] });
    assert.deepEqual(p2.env.optedIn, ["GITHUB_TOKEN"]);
    assert.equal(JSON.stringify(p2).includes("ghp_test_github_token_val"), false, "opted-in secret must stay redacted in preview");
    const r2 = await panel["packdeck.hook.test"]({ id: libHook.id, previewHash: p2.previewHash, envOptIn: ["GITHUB_TOKEN"] });
    const observed2 = JSON.parse(String(r2.verdict.injectedContext));
    assert.equal(observed2.githubToken, "ghp_test_github_token_val");
    assert.equal(observed2.hasOpenAi, false);

    // 3. Custom folder emits warning and is NEVER deleted after run
    const customDir = path.join(root, "user-project");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, "keep-me.txt"), "precious");
    const p3 = panel["packdeck.hook.preview"]({ id: libHook.id, cwd: customDir });
    assert.equal(p3.cwdMode, "custom");
    assert.ok(p3.cwdWarning && p3.cwdWarning.includes(customDir));
    const r3 = await panel["packdeck.hook.test"]({ id: libHook.id, previewHash: p3.previewHash, cwd: customDir });
    assert.equal(r3.cwdMode, "custom");
    assert.ok(r3.cwdWarning);
    assert.equal(r3.scratchDiff.available, false);
    assert.equal(fs.existsSync(path.join(customDir, "keep-me.txt")), true, "custom directory must never be deleted");
    assert.equal(fs.existsSync(path.join(customDir, "created.txt")), true);
  } finally {
    cleanup();
  }
});

test("parses harness-accurate verdicts across all 6 dialects (allow, deny/block, ask, rewrite, inject, fail-open, fail-closed, invalid-json)", async () => {
  const { root, homes, env, cleanup } = makeTempEnv();
  try {
    // A single flexible script controlled by the editable stdin payload's `mode` field.
    const driverScript = path.join(homes.claude, "hooks", "verdict-driver.mjs");
    writeExecutableScript(
      driverScript,
      `#!${process.execPath}
import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const mode = input.mode;
if (mode === "empty-allow") process.exit(0);
if (mode === "exit-2-block") { console.error("Blocked dangerous command"); process.exit(2); }
if (mode === "exit-1-error") { console.error("Script crashed"); process.exit(1); }
if (mode === "invalid-json") { console.log("{broken json"); process.exit(0); }
if (mode === "claude-deny") {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Policy denied" } }));
} else if (mode === "claude-ask") {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "Confirm first" } }));
} else if (mode === "claude-rewrite") {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "echo safe" } } }));
} else if (mode === "claude-inject") {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Follow strict mode" } }));
} else if (mode === "codex-block") {
  console.log(JSON.stringify({ decision: "block", reason: "Force push blocked" }));
} else if (mode === "agy-rewrite") {
  console.log(JSON.stringify({ decision: "allow", overwrite: { CommandLine: "ls -la" } }));
} else if (mode === "agy-inject") {
  console.log(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: "Check lint" } }] }));
} else if (mode === "agy-unknown-key") {
  console.log(JSON.stringify({ additionalContext: "wrong key for Antigravity PreInvocation" }));
} else if (mode === "cursor-ask") {
  console.log(JSON.stringify({ permission: "ask", user_message: "Run shell?", agent_message: "Waiting for user" }));
} else if (mode === "cursor-rewrite") {
  console.log(JSON.stringify({ permission: "allow", updated_input: { command: "bun test" } }));
} else if (mode === "copilot-deny") {
  console.log(JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: "Copilot blocked" }));
} else if (mode === "copilot-rewrite") {
  console.log(JSON.stringify({ permissionDecision: "allow", modifiedArgs: { command: "git status" } }));
}
`,
    );

    // One fail-open hook and one fail-closed hook (using Claude Code's documented onFailure setting)
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: `"${process.execPath}" "${driverScript}"`, failClosed: false, onFailure: "continue" },
                { type: "command", command: `"${process.execPath}" "${driverScript}" --strict`, failClosed: true, onFailure: "block" },
              ],
            },
          ],
        },
      }, null, 2),
    );

    const engine = openTestEngine(homes, env);
    const hooks = engine.hooks({ harness: "claude" });
    const openHook = hooks.find((h) => h.onFailure === "continue")!;
    const closedHook = hooks.find((h) => h.onFailure === "block")!;

    const runCase = async (hookId: string, dialect: (typeof HOOK_DIALECTS)[number], event: string, mode: string) => {
      const preset = buildHookStdinPreset(dialect, event, "/tmp/scratch", "Bash");
      const stdinJson = JSON.stringify({ ...preset.payload, mode });
      const preview = engine.previewHookTest(hookId, { dialect, event, stdinJson });
      return engine.runHookTest(hookId, { dialect, event, stdinJson, confirmed: true, previewHash: preview.previewHash });
    };

    const rAllow = await runCase(openHook.id, "claude", "PreToolUse", "empty-allow");
    assert.equal(rAllow.verdict.kind, "allow");
    assert.equal(rAllow.verdict.blocksAction, false);

    const rExit2Claude = await runCase(openHook.id, "claude", "PreToolUse", "exit-2-block");
    assert.equal(rExit2Claude.exitCode, 2);
    assert.equal(rExit2Claude.verdict.kind, "deny");
    assert.equal(rExit2Claude.verdict.blocksAction, true);
    assert.match(rExit2Claude.verdict.reason ?? "", /Blocked dangerous command/);

    const rExit2Grok = await runCase(openHook.id, "grok", "PreToolUse", "exit-2-block");
    assert.equal(rExit2Grok.verdict.kind, "deny");

    // Antigravity treats ALL non-zero exit codes (including exit 2) as execution error: user hooks always fail open,
    // while organization-enforced PreToolUse hooks fail closed.
    const rExit2AgyOpen = await runCase(openHook.id, "antigravity", "PreToolUse", "exit-2-block");
    assert.equal(rExit2AgyOpen.verdict.kind, "fail-open");
    assert.equal(rExit2AgyOpen.verdict.blocksAction, false);
    const rExit2AgyUserClosed = await runCase(closedHook.id, "antigravity", "PreToolUse", "exit-2-block");
    // The exit code shows the program ran, and user hooks ignore failClosed/onFailure in Antigravity.
    assert.equal(rExit2AgyUserClosed.exitCode, 2);
    assert.equal(rExit2AgyUserClosed.verdict.kind, "fail-open");
    assert.equal(rExit2AgyUserClosed.verdict.blocksAction, false);
    const vExit2AgyEnforced = parseHookVerdict({ dialect: "antigravity", event: "PreToolUse", exitCode: 2, stdout: "", stderr: "Blocked", enforced: true });
    assert.equal(vExit2AgyEnforced.kind, "fail-closed");
    assert.equal(vExit2AgyEnforced.blocksAction, true);

    const rFailOpen = await runCase(openHook.id, "claude", "PreToolUse", "exit-1-error");
    assert.equal(rFailOpen.exitCode, 1);
    assert.equal(rFailOpen.verdict.kind, "fail-open");
    assert.equal(rFailOpen.verdict.blocksAction, false);

    const rFailClosed = await runCase(closedHook.id, "claude", "PreToolUse", "exit-1-error");
    assert.equal(rFailClosed.exitCode, 1);
    assert.equal(rFailClosed.verdict.kind, "fail-closed");
    assert.equal(rFailClosed.verdict.blocksAction, true);

    const rInvalid = await runCase(openHook.id, "claude", "PreToolUse", "invalid-json");
    assert.equal(rInvalid.verdict.kind, "invalid-json");
    assert.ok(rInvalid.verdict.parseError);

    const rClaudeDeny = await runCase(openHook.id, "claude", "PreToolUse", "claude-deny");
    assert.equal(rClaudeDeny.verdict.kind, "deny");
    assert.equal(rClaudeDeny.verdict.reason, "Policy denied");

    const rClaudeAsk = await runCase(openHook.id, "claude", "PreToolUse", "claude-ask");
    assert.equal(rClaudeAsk.verdict.kind, "ask");

    const rClaudeRewrite = await runCase(openHook.id, "claude", "PreToolUse", "claude-rewrite");
    assert.equal(rClaudeRewrite.verdict.kind, "rewrite");
    assert.deepEqual(rClaudeRewrite.verdict.updatedInput, { command: "echo safe" });

    const rClaudeInject = await runCase(openHook.id, "claude", "UserPromptSubmit", "claude-inject");
    assert.equal(rClaudeInject.verdict.kind, "inject");
    assert.equal(rClaudeInject.verdict.injectedContext, "Follow strict mode");

    const rCodexBlock = await runCase(openHook.id, "codex", "PreToolUse", "codex-block");
    assert.equal(rCodexBlock.verdict.kind, "deny");
    assert.equal(rCodexBlock.verdict.blocksAction, true);

    const rAgyRewrite = await runCase(openHook.id, "antigravity", "PreToolUse", "agy-rewrite");
    assert.equal(rAgyRewrite.verdict.kind, "rewrite");
    assert.deepEqual(rAgyRewrite.verdict.updatedInput, { CommandLine: "ls -la" });

    const rAgyInject = await runCase(openHook.id, "antigravity", "PreInvocation", "agy-inject");
    assert.equal(rAgyInject.verdict.kind, "inject");
    assert.ok(Array.isArray(rAgyInject.verdict.injectedContext));

    // Antigravity strict protojson rejects unknown top-level keys on PreInvocation
    const rAgyUnknown = await runCase(openHook.id, "antigravity", "PreInvocation", "agy-unknown-key");
    assert.equal(rAgyUnknown.verdict.kind, "invalid-json");
    assert.match(rAgyUnknown.verdict.parseError ?? "", /additionalContext/);

    const rCursorAsk = await runCase(openHook.id, "cursor", "beforeShellExecution", "cursor-ask");
    assert.equal(rCursorAsk.verdict.kind, "ask");
    assert.equal(rCursorAsk.verdict.userMessage, "Run shell?");
    assert.equal(rCursorAsk.verdict.agentMessage, "Waiting for user");

    const rCursorRewrite = await runCase(openHook.id, "cursor", "beforeShellExecution", "cursor-rewrite");
    assert.equal(rCursorRewrite.verdict.kind, "rewrite");
    assert.deepEqual(rCursorRewrite.verdict.updatedInput, { command: "bun test" });

    const rCopilotDeny = await runCase(openHook.id, "copilot", "preToolUse", "copilot-deny");
    assert.equal(rCopilotDeny.verdict.kind, "deny");
    assert.equal(rCopilotDeny.verdict.reason, "Copilot blocked");

    const rCopilotRewrite = await runCase(openHook.id, "copilot", "preToolUse", "copilot-rewrite");
    assert.equal(rCopilotRewrite.verdict.kind, "rewrite");
    assert.deepEqual(rCopilotRewrite.verdict.updatedInput, { command: "git status" });
  } finally {
    cleanup();
  }
});

test("process-group containment kills hanging hook + SIGTERM-ignoring grandchild on timeout, packdeck.hook.cancel, and packdeck.stop-ai", { skip: process.platform === "win32" && "Windows has no POSIX process groups or SIGTERM" }, async () => {
  const { root, homes, env, cleanup } = makeTempEnv();
  try {
    const pidFile = path.join(root, "grandchild.pid");
    const hangScript = path.join(homes.claude, "hooks", "hang.mjs");
    writeExecutableScript(
      hangScript,
      `#!${process.execPath}
import { spawn } from "node:child_process";
import fs from "node:fs";
process.on("SIGTERM", () => {});
const grand = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), "utf8");
setInterval(() => {}, 1000);
`,
    );
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${process.execPath}" "${hangScript}"`, onFailure: "block" }] }],
        },
      }, null, 2),
    );

    const engine = openTestEngine(homes, env);
    const panel = createPanelRequests(engine);
    const hook = engine.hooks({ harness: "claude" })[0];

    // 1. Timeout enforcement kills both parent and SIGTERM-ignoring grandchild and cleans up scratch
    const pTimeout = engine.previewHookTest(hook.id, { timeoutMs: 400 });
    const rTimeout = await engine.runHookTest(hook.id, {
      timeoutMs: 400,
      confirmed: true,
      previewHash: pTimeout.previewHash,
      stopGraceMs: 150,
    });
    assert.equal(rTimeout.timedOut, true);
    assert.equal(rTimeout.verdict.kind, "fail-closed");
    assert.equal(rTimeout.scratchCleanedUp, true);
    assert.equal(fs.existsSync(rTimeout.cwd), false);
    const grandPid1 = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(grandPid1) && grandPid1 > 1);
    assert.equal(isPidAlive(grandPid1), false, `grandchild ${grandPid1} must be dead after timeout`);

    // 2. Explicit packdeck.hook.cancel stops running hook and grandchild
    fs.rmSync(pidFile, { force: true });
    const pCancel = panel["packdeck.hook.preview"]({ id: hook.id, timeoutSec: 30 });
    const runPromise = panel["packdeck.hook.test"]({ id: hook.id, runId: "cancel-run-1", previewHash: pCancel.previewHash, timeoutSec: 30 });
    const grandPid2 = Number(await waitForFile(pidFile));
    assert.equal(isPidAlive(grandPid2), true);

    // Duplicate runId while active is refused
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: hook.id, runId: "cancel-run-1", previewHash: pCancel.previewHash, timeoutSec: 30 }),
      /already running/i,
    );

    const cancelResp = panel["packdeck.hook.cancel"]({ runId: "cancel-run-1" });
    assert.deepEqual(cancelResp, { cancelled: true, runId: "cancel-run-1" });
    const rCancel = await runPromise;
    assert.equal(rCancel.cancelled, true);
    assert.equal(rCancel.verdict.kind, "cancelled");
    assert.equal(rCancel.scratchCleanedUp, true);
    assert.equal(fs.existsSync(rCancel.cwd), false);
    assert.equal(isPidAlive(grandPid2), false, `grandchild ${grandPid2} must be dead after cancel`);

    // Cancelling unknown runId returns cancelled: false cleanly
    assert.deepEqual(panel["packdeck.hook.cancel"]({ runId: "unknown" }), { cancelled: false, runId: "unknown" });

    // 3. packdeck.stop-ai stops active hook test and reports program tracking cleanly
    fs.rmSync(pidFile, { force: true });
    const progEvents: boolean[] = [];
    const trackedPanel = createPanelRequests(engine, { programs: (running) => progEvents.push(running) });
    assert.equal(startsProgram("packdeck.hook.test", { id: hook.id }), true);
    const run2 = trackedPanel["packdeck.hook.test"]({ id: hook.id, runId: "stop-ai-run", previewHash: pCancel.previewHash, timeoutSec: 30 });
    const grandPid3 = Number(await waitForFile(pidFile));
    assert.equal(progEvents.at(-1), true);
    const stopRes = await trackedPanel["packdeck.stop-ai"]();
    assert.deepEqual(stopRes, { stopped: true });
    const rStopAi = await run2;
    assert.equal(rStopAi.cancelled, true);
    assert.equal(isPidAlive(grandPid3), false);
    assert.equal(progEvents.at(-1), false);
  } finally {
    cleanup();
  }
});

test("enforces 256 KiB output caps on both stdout and stderr without splitting UTF-8 code points", async () => {
  const { homes, env, cleanup } = makeTempEnv();
  try {
    const noisyScript = path.join(homes.claude, "hooks", "noisy.mjs");
    writeExecutableScript(
      noisyScript,
      `#!${process.execPath}
// Write > 300 KiB of 4-byte emoji on stdout and > 300 KiB of ASCII on stderr
const emojiChunk = "🚀".repeat(25_000); // 100,000 UTF-8 bytes
for (let i = 0; i < 4; i++) process.stdout.write(emojiChunk);
process.stderr.write("E".repeat(300_000));
`,
    );
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${process.execPath}" "${noisyScript}"` }] }],
        },
      }, null, 2),
    );
    const engine = openTestEngine(homes, env);
    const hook = engine.hooks({ harness: "claude" })[0];
    const preview = engine.previewHookTest(hook.id);
    const result = await engine.runHookTest(hook.id, { confirmed: true, previewHash: preview.previewHash });

    assert.equal(result.exitCode, 0);
    assert.equal(result.stdoutTruncated, true);
    assert.equal(result.stderrTruncated, true);
    assert.ok(result.stdoutTotalBytes >= 400_000);
    assert.ok(result.stderrTotalBytes === 300_000);
    assert.ok(Buffer.byteLength(result.stdout, "utf8") <= MAX_HOOK_OUTPUT_BYTES);
    assert.ok(Buffer.byteLength(result.stderr, "utf8") <= MAX_HOOK_OUTPUT_BYTES);
    assert.equal(result.stdout.includes("\uFFFD"), false, "UTF-8 boundary must not split emoji into replacement character");
    assert.equal(result.verdict.kind, "invalid-json");
    assert.match(result.verdict.reason ?? "", /truncation/i);
  } finally {
    cleanup();
  }
});

test("keeps HTTP hooks dry-run by default and supports explicit allowHttp opt-in against local loopback server", async () => {
  const { homes, env, cleanup } = makeTempEnv();
  let requestsReceived = 0;
  let mode: "deny" | "error" | "large" | "slow" = "deny";
  const server = http.createServer((req, res) => {
    requestsReceived += 1;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (mode === "deny") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ decision: "deny", reason: "Blocked by HTTP webhook" }));
      } else if (mode === "error") {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("internal error");
      } else if (mode === "large") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("X".repeat(300_000));
      } else if (mode === "slow") {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200);
            res.end("{}");
          }
        }, 5_000).unref();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}/hook`;

  try {
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "http",
                  url,
                  headers: { Authorization: "Bearer secret-webhook-token", "X-Env": "test" },
                  onFailure: "block",
                },
              ],
            },
          ],
        },
      }, null, 2),
    );

    const engine = openTestEngine(homes, env);
    const panel = createPanelRequests(engine);
    const httpHook = engine.hooks({ harness: "claude" })[0];
    assert.equal(httpHook.kind, "http");

    // 1. Preview redacts Authorization header and marks dryRun=true
    const preview = panel["packdeck.hook.preview"]({ id: httpHook.id });
    assert.equal(preview.runnable, true);
    assert.equal(preview.httpRequest?.dryRun, true);
    assert.equal(preview.httpRequest?.headers.Authorization, "[redacted]");
    assert.equal(preview.httpRequest?.headers["X-Env"], "test");
    assert.equal(JSON.stringify(preview).includes("secret-webhook-token"), false);

    // 2. Running WITHOUT allowHttp stays strictly dry-run (0 HTTP requests sent!)
    const dryRes = await panel["packdeck.hook.test"]({ id: httpHook.id, previewHash: preview.previewHash });
    assert.equal(dryRes.httpDryRun, true);
    assert.equal(dryRes.verdict.kind, "dry-run");
    assert.equal(requestsReceived, 0, "default HTTP hook test must make zero network requests");

    // 3. CLI --run without --preview-hash is refused; CLI --run --preview-hash without --allow-http stays strictly dry-run
    const cliNoHash = runCli(["hooks", "test", httpHook.id, "--run", "--json"], env);
    assert.notEqual(cliNoHash.status, 0);
    assert.match(cliNoHash.stderr, /--preview-hash/i);
    assert.equal(requestsReceived, 0);

    const cliDryPrev = runCli(["hooks", "test", httpHook.id, "--json"], env);
    assert.equal(cliDryPrev.status, 0, cliDryPrev.stderr);
    const cliDryHash = JSON.parse(cliDryPrev.stdout).previewHash as string;
    const cliDry = runCli(["hooks", "test", httpHook.id, "--run", "--preview-hash", cliDryHash, "--json"], env);
    assert.equal(cliDry.status, 0, cliDry.stderr);
    assert.equal(JSON.parse(cliDry.stdout).httpDryRun, true);
    assert.equal(requestsReceived, 0);

    // 4. Explicit opt-in sends live POST and parses deny verdict
    const livePreview = panel["packdeck.hook.preview"]({ id: httpHook.id, allowHttp: true });
    assert.equal(livePreview.httpRequest?.dryRun, false);
    const liveDeny = await panel["packdeck.hook.test"]({ id: httpHook.id, previewHash: livePreview.previewHash, allowHttp: true });
    assert.equal(requestsReceived, 1);
    assert.equal(liveDeny.httpDryRun, false);
    assert.equal(liveDeny.httpStatus, 200);
    assert.equal(liveDeny.verdict.kind, "deny");
    assert.equal(liveDeny.verdict.reason, "Blocked by HTTP webhook");

    // 5. HTTP 500 with onFailure="block" -> fail-closed
    mode = "error";
    const liveErr = await panel["packdeck.hook.test"]({ id: httpHook.id, previewHash: livePreview.previewHash, allowHttp: true });
    assert.equal(liveErr.httpStatus, 500);
    assert.equal(liveErr.verdict.kind, "fail-closed");

    // 6. Large response body > 256 KiB truncated cleanly
    mode = "large";
    const liveLarge = await panel["packdeck.hook.test"]({ id: httpHook.id, previewHash: livePreview.previewHash, allowHttp: true });
    assert.equal(liveLarge.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(liveLarge.stdout, "utf8") <= MAX_HOOK_OUTPUT_BYTES);
    assert.equal(liveLarge.verdict.kind, "invalid-json");

    // 7. Timeout aborts slow HTTP server cleanly
    mode = "slow";
    const slowPreview = panel["packdeck.hook.preview"]({ id: httpHook.id, allowHttp: true, timeoutMs: 200 });
    const liveSlow = await panel["packdeck.hook.test"]({ id: httpHook.id, previewHash: slowPreview.previewHash, allowHttp: true, timeoutMs: 200 });
    assert.equal(liveSlow.timedOut, true);
    assert.equal(liveSlow.verdict.kind, "fail-closed");

    // 8. Link-local metadata HTTP hook URL is refused
    fs.writeFileSync(
      path.join(homes.codex, "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "http", url: "http://169.254.169.254/latest/meta-data" }] }] } }),
    );
    const metaHook = engine.hooks({ harness: "codex" })[0];
    const metaPreview = engine.previewHookTest(metaHook.id, { allowHttp: true });
    assert.equal(metaPreview.runnable, false);
    assert.match(metaPreview.refusedReason ?? "", /metadata/i);
  } finally {
    server.close();
    cleanup();
  }
});

test("supports CLI end-to-end options, stashed/quarantined hooks, non-runnable extensions, timeout clamps, and Windows Job Object quoting", async () => {
  const { root, homes, env, cleanup } = makeTempEnv();
  try {
    // 1. Standalone script + inline hook + Pi extension + prompt hook
    const standalone = path.join(homes.copilot!, "hooks", "check.mjs");
    writeExecutableScript(standalone, `${nodeLaunchLines}console.log(JSON.stringify({ permissionDecision: "allow" }));\n`);
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: `"${process.execPath}" -e "console.log(JSON.stringify({ decision: 'allow' }))"`, timeout: 700 }] },
            { matcher: "Write", hooks: [{ type: "prompt", prompt: "Check write safety" }] },
          ],
        },
      }, null, 2),
    );
    fs.mkdirSync(path.join(homes.pi!, "extensions"), { recursive: true });
    fs.writeFileSync(path.join(homes.pi!, "extensions", "guard.ts"), "export default function() {}\n");

    const engine = openTestEngine(homes, env);
    const hooks = engine.hooks();
    const standaloneHook = hooks.find((h) => h.rootId === "copilot")!;
    const inlineHook = hooks.find((h) => h.rootId === "claude" && h.kind === "command")!;
    const promptHook = hooks.find((h) => h.kind === "prompt")!;
    const extHook = hooks.find((h) => h.kind === "extension")!;

    // Timeout > 600s clamps to 600s with warning; 500s stays unclamped; Cursor fallback is 30s; invalid throws
    assert.deepEqual(resolveTimeoutMs(undefined, { dialect: "cursor", event: "beforeShellExecution" }), {
      timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
      maxMs: MAX_HOOK_TIMEOUT_MS,
      maxFromAgent: false,
      fromHook: false,
    });
    assert.equal(resolveTimeoutMs(500, { dialect: "claude", event: "PreToolUse" }).timeoutMs, 500_000);
    assert.equal(resolveTimeoutMs(500, { dialect: "claude", event: "PreToolUse" }).warning, undefined);
    assert.equal(resolveTimeoutMs(700, { dialect: "claude", event: "PreToolUse" }).timeoutMs, MAX_HOOK_TIMEOUT_MS);
    assert.ok(resolveTimeoutMs(700, { dialect: "claude", event: "PreToolUse" }).warning);
    assert.throws(() => resolveTimeoutMs(undefined, { dialect: "claude", event: "PreToolUse", timeoutSec: 0 }), /positive/i);
    assert.throws(() => resolveTimeoutMs(undefined, { dialect: "claude", event: "PreToolUse", timeoutMs: -5 }), /positive/i);

    const clampPreview = engine.previewHookTest(inlineHook.id);
    assert.equal(clampPreview.timeoutMs, MAX_HOOK_TIMEOUT_MS);
    assert.equal(clampPreview.timeoutClamped, true);

    // Extensions and prompt hooks are previewable with runnable=false
    assert.equal(engine.previewHookTest(extHook.id).runnable, false);
    assert.equal(engine.previewHookTest(promptHook.id).runnable, false);

    // Quarantine standalone hook and stash inline hook -> both remain testable without re-enabling
    engine.toggleHook(standaloneHook.id, false);
    engine.toggleHook(inlineHook.id, false);
    const qPreview = engine.previewHookTest(standaloneHook.id);
    assert.equal(qPreview.runnable, true);
    assert.ok(qPreview.warnings.some((w) => /quarantined/i.test(w)));
    const qRes = await engine.runHookTest(standaloneHook.id, { confirmed: true, previewHash: qPreview.previewHash });
    assert.equal(qRes.verdict.kind, "allow");
    assert.equal(engine.hooks({ harness: "copilot" })[0].quarantined, true, "testing must not unquarantine hook");

    const sPreview = engine.previewHookTest(inlineHook.id);
    assert.equal(sPreview.runnable, true);
    assert.ok(sPreview.warnings.some((w) => /stashed/i.test(w)));

    // CLI two-step preview -> --run --preview-hash with --stdin-file and --json works cleanly,
    // while omitting or mismatching --preview-hash is refused.
    const stdinFile = path.join(root, "payload.json");
    fs.writeFileSync(stdinFile, JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }));
    const cliRunNoHash = runCli(["hooks", "test", inlineHook.id, "--run", "--stdin-file", stdinFile, "--timeout", "10", "--json"], env);
    assert.notEqual(cliRunNoHash.status, 0);
    assert.match(cliRunNoHash.stderr, /--preview-hash/i);

    const cliPrev = runCli(["hooks", "test", inlineHook.id, "--stdin-file", stdinFile, "--timeout", "10", "--json"], env);
    assert.equal(cliPrev.status, 0, cliPrev.stderr);
    const cliPrevHash = JSON.parse(cliPrev.stdout).previewHash as string;
    const cliRunWrongHash = runCli(["hooks", "test", inlineHook.id, "--run", "--preview-hash", "0".repeat(64), "--stdin-file", stdinFile, "--timeout", "10", "--json"], env);
    assert.notEqual(cliRunWrongHash.status, 0);
    assert.match(cliRunWrongHash.stderr, /preview changed/i);

    const cliRun = runCli(["hooks", "test", inlineHook.id, "--run", "--preview-hash", cliPrevHash, "--stdin-file", stdinFile, "--timeout", "10", "--json"], env);
    assert.equal(cliRun.status, 0, cliRun.stderr);
    const parsedRun = JSON.parse(cliRun.stdout);
    assert.equal(parsedRun.verdict.kind, "allow");
    assert.equal(parsedRun.exitCode, 0);

    // CLI rejects conflicting --run and --preview
    const cliBad = runCli(["hooks", "test", inlineHook.id, "--run", "--preview"], env);
    assert.notEqual(cliBad.status, 0);
    assert.match(cliBad.stderr, /cannot combine/i);

    // Windows Job Object command line quoting & PACKDECK_JOB_* scrubbing check
    const winLine = buildWindowsJobCommandLine(["C:\\Program Files\\nodejs\\node.exe", "C:\\my hooks\\check.mjs", 'say "hi"'], { PATH: "" });
    assert.equal(winLine, '"C:\\Program Files\\nodejs\\node.exe" "C:\\my hooks\\check.mjs" "say \\"hi\\""');
    const winShellLine = buildWindowsJobCommandLine(
      ["C:\\Windows\\System32\\cmd.exe", "/d", "/s", "/c", 'node "C:\\my hooks\\check.mjs" | findstr ok'],
      { PATH: "" },
      true,
    );
    assert.equal(winShellLine, 'C:\\Windows\\System32\\cmd.exe /d /s /c "node "C:\\my hooks\\check.mjs" | findstr ok"');
    const winBatchLine = buildWindowsJobCommandLine(
      ["C:\\my hooks\\guard.cmd", "hello & world", "plain"],
      { PATH: "", SystemRoot: "C:\\Windows" },
    );
    assert.equal(winBatchLine, 'C:\\Windows\\System32\\cmd.exe /d /s /c ""C:\\my hooks\\guard.cmd" "hello & world" plain"');
    const scrubbed = scrubHookEnv({ PACKDECK_JOB_LINE: "evil", SAFE_VAR: "ok", MY_API_KEY: "secret" }, { envOptIn: ["PACKDECK_JOB_LINE"] });
    assert.equal(scrubbed.childEnv.PACKDECK_JOB_LINE, undefined, "PACKDECK_JOB_* must never be opt-inable");
    assert.equal(scrubbed.childEnv.MY_API_KEY, undefined);
    assert.equal(scrubbed.childEnv.SAFE_VAR, "ok");
  } finally {
    cleanup();
  }
});

test("review regressions: explicit args, shell syntax detection, symlinked homes, scratch stdin substitution, previewHash env/failClosed, nonstandard HTTP headers, framing/premature close/flood, metadata IPv6 SSRF, and abort-before-spawn", async () => {
  const { root, homes, env, cleanup } = makeTempEnv();
  let lastReqHeaders: http.IncomingHttpHeaders = {};
  let lastReqBody = "";
  let serverMode: "echo-headers" | "premature-close" | "flood-valid-json" = "echo-headers";
  const server = http.createServer((req, res) => {
    lastReqHeaders = req.headers;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      lastReqBody = Buffer.concat(chunks).toString("utf8");
      if (serverMode === "echo-headers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ decision: "allow" }));
      } else if (serverMode === "premature-close") {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "120" });
        res.flushHeaders();
        res.socket?.destroy();
      } else if (serverMode === "flood-valid-json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        // Send a valid JSON prefix followed by >16 MiB of trailing whitespace so the flood limit trips.
        res.write("{}\n");
        const pad = Buffer.alloc(1024 * 1024, 0x20);
        let sent = 0;
        const pump = () => {
          while (sent < 18 && !res.destroyed) {
            sent += 1;
            if (!res.write(pad)) {
              res.once("drain", pump);
              return;
            }
          }
          if (!res.destroyed) res.end();
        };
        pump();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Explicit args array in JSON and TOML runs directly without shell expansion even with metacharacters
    const echoArgsScript = path.join(homes.claude, "hooks", "echo-args.mjs");
    const injectedMarker = path.join(root, "shell-injection-ran.txt");
    writeExecutableScript(
      echoArgsScript,
      `#!${process.execPath}
import fs from "node:fs";
const payload = JSON.parse(fs.readFileSync(0, "utf8"));
console.log(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    additionalContext: JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), payloadCwd: payload.cwd, envFlag: process.env.HOOK_LOCAL_FLAG ?? null }),
  },
}));
`,
    );
    const metaArg = `hello; touch ${injectedMarker} $(echo bad)`;
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: process.execPath,
                  args: [echoArgsScript, metaArg],
                  env: { HOOK_LOCAL_FLAG: "v1" },
                  failClosed: false,
                },
              ],
            },
          ],
        },
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(homes.kimi!, "config.toml"),
      `[[hooks]]
event = "PreToolUse"
matcher = "Bash"
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(echoArgsScript)}, ${JSON.stringify(metaArg)}]

[[hooks]]
event = "PreToolUse"
matcher = "Write"
type = "http"
url = "${baseUrl}/kimi"
[hooks.headers]
Authorization = "Bearer kimi-secret"
X-Kimi-Header = "from-toml-subtable"
`,
    );

    // 2. Nonstandard HTTP hook headers: Antigravity named group + OpenCode JSONC + Grok TOML inline table
    fs.writeFileSync(
      path.join(homes.gemini, "hooks.json"),
      JSON.stringify({
        "security-group": {
          enabled: true,
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [
                {
                  type: "http",
                  url: `${baseUrl}/agy`,
                  headers: {
                    Authorization: "Bearer agy-secret",
                    "X-Agy-Group": "yes",
                    "Content-Length": "9999",
                    Host: "spoofed.example",
                    "Transfer-Encoding": "chunked",
                  },
                  failClosed: true,
                },
              ],
            },
          ],
        },
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(homes.opencode!, "opencode.jsonc"),
      `{
  // OpenCode JSONC comment
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "http",
            "url": "${baseUrl}/opencode",
            "headers": {
              "Authorization": "Bearer oc-secret",
              "X-OpenCode": "jsonc-ok",
            },
          },
        ],
      },
    ],
  },
}
`,
    );
    fs.writeFileSync(
      path.join(homes.grok, "config.toml"),
      `[[hooks.PreToolUse]]
matcher = "Bash"
hooks = [{ type = "http", url = "${baseUrl}/grok", failClosed = true, headers = { Authorization = "Bearer grok-secret", "X-Grok-Toml" = "inline-ok" } }]
`,
    );

    const engine = openTestEngine(homes, env);
    const panel = createPanelRequests(engine);
    const allHooks = engine.hooks();
    const jsonArgsHook = allHooks.find((h) => h.rootId === "claude" && h.kind === "command")!;
    const tomlArgsHook = allHooks.find((h) => h.rootId === "kimi" && h.kind === "command")!;
    assert.ok(jsonArgsHook && tomlArgsHook);

    for (const h of [jsonArgsHook, tomlArgsHook]) {
      const p = panel["packdeck.hook.preview"]({ id: h.id });
      assert.equal(p.useShell, false, `explicit args hook ${h.id} must not invoke a shell`);
      assert.deepEqual(p.argv, [process.execPath, echoArgsScript, metaArg]);

      // Passing preview.stdinJson back directly (and edited) must substitute the real scratch cwd
      const editedStdin = JSON.stringify({ ...JSON.parse(p.stdinJson), customNote: "edited" }, null, 2);
      const pEdited = panel["packdeck.hook.preview"]({ id: h.id, stdinJson: editedStdin });
      const res = await panel["packdeck.hook.test"]({ id: h.id, previewHash: pEdited.previewHash, stdinJson: editedStdin });
      assert.equal(res.exitCode, 0);
      assert.equal(fs.existsSync(injectedMarker), false, "metacharacter arg must never be interpreted by a shell");
      const info = JSON.parse(String(res.verdict.injectedContext));
      assert.deepEqual(info.argv, [metaArg]);
      assert.equal(info.cwd, res.cwd);
      assert.equal(info.payloadCwd, res.cwd, "placeholder scratch cwd in stdinJson must be substituted with actual scratch dir");
      assert.equal(info.payloadCwd.includes("<uuid>"), false);
    }

    // 3. Editing hook env, failClosed, or onFailure on an inline hook invalidates previewHash
    const beforeEnvEdit = panel["packdeck.hook.preview"]({ id: jsonArgsHook.id });
    const claudeSettingsPath = path.join(homes.claude, "settings.json");
    const claudeDoc = JSON.parse(fs.readFileSync(claudeSettingsPath, "utf8"));
    claudeDoc.hooks.PreToolUse[0].hooks[0].env.HOOK_LOCAL_FLAG = "v2";
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeDoc, null, 2));
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: jsonArgsHook.id, previewHash: beforeEnvEdit.previewHash }),
      /preview changed/i,
    );
    const beforeFailEdit = panel["packdeck.hook.preview"]({ id: jsonArgsHook.id });
    claudeDoc.hooks.PreToolUse[0].hooks[0].failClosed = true;
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeDoc, null, 2));
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: jsonArgsHook.id, previewHash: beforeFailEdit.previewHash }),
      /preview changed/i,
    );
    const beforeOnFailureEdit = panel["packdeck.hook.preview"]({ id: jsonArgsHook.id });
    claudeDoc.hooks.PreToolUse[0].hooks[0].onFailure = "block";
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeDoc, null, 2));
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: jsonArgsHook.id, previewHash: beforeOnFailureEdit.previewHash }),
      /preview changed/i,
    );
    const beforeAsyncEdit = panel["packdeck.hook.preview"]({ id: jsonArgsHook.id });
    claudeDoc.hooks.PreToolUse[0].hooks[0].async = true;
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeDoc, null, 2));
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: jsonArgsHook.id, previewHash: beforeAsyncEdit.previewHash }),
      /preview changed/i,
    );
    const beforeRewakeEdit = panel["packdeck.hook.preview"]({ id: jsonArgsHook.id });
    claudeDoc.hooks.PreToolUse[0].hooks[0].asyncRewake = true;
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeDoc, null, 2));
    await assert.rejects(
      () => panel["packdeck.hook.test"]({ id: jsonArgsHook.id, previewHash: beforeRewakeEdit.previewHash }),
      /preview changed/i,
    );

    // 4. Shell syntax detection routes backslash-escaped words, subshells, brace expressions, and comments to shell
    assert.equal(needsShellExecution("echo foo\\ bar", "linux"), true);
    assert.equal(needsShellExecution('echo "a\\"b"', "linux"), true);
    assert.equal(needsShellExecution("(echo ok)", "linux"), true);
    assert.equal(needsShellExecution("echo {a,b}", "linux"), true);
    assert.equal(needsShellExecution("echo ok # trailing comment", "linux"), true);
    assert.equal(needsShellExecution("node /path/to/hook.js --flag", "linux"), false);
    assert.equal(needsShellExecution('node "C:\\Program Files\\hook.js"', "win32"), false);

    if (process.platform !== "win32") {
      fs.writeFileSync(
        path.join(homes.codex, "hooks.json"),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  { type: "command", command: 'printf "{\\"continue\\":true}" && printf "%s" foo\\ bar >&2 # ignored comment' },
                  { type: "command", command: '(printf "{\\"continue\\":true}")' },
                ],
              },
            ],
          },
        }, null, 2),
      );
      const codexHooks = engine.hooks({ harness: "codex" });
      assert.equal(codexHooks.length, 2);
      for (const ch of codexHooks) {
        const p = engine.previewHookTest(ch.id);
        assert.equal(p.useShell, true);
        const r = await engine.runHookTest(ch.id, { confirmed: true, previewHash: p.previewHash });
        assert.equal(r.exitCode, 0);
        assert.equal(r.verdict.kind, "allow");
      }
    }

    // 5. Nonstandard HTTP headers parsed, redacted in preview, framing headers stripped, and sent live
    const agyHttp = engine.hooks({ harness: "antigravity" }).find((h) => h.kind === "http")!;
    const ocHttp = engine.hooks({ harness: "opencode" }).find((h) => h.kind === "http")!;
    const grokHttp = engine.hooks({ harness: "grok" }).find((h) => h.kind === "http")!;
    const kimiHttp = engine.hooks({ harness: "kimi" }).find((h) => h.kind === "http")!;
    assert.ok(agyHttp && ocHttp && grokHttp && kimiHttp);

    const agyPrev = panel["packdeck.hook.preview"]({ id: agyHttp.id, allowHttp: true });
    assert.equal(agyPrev.httpRequest?.headers.Authorization, "[redacted]");
    assert.equal(agyPrev.httpRequest?.headers["X-Agy-Group"], "yes");
    assert.equal(agyPrev.httpRequest?.headers["Content-Length"], undefined, "framing header Content-Length must be filtered");
    assert.equal(agyPrev.httpRequest?.headers.Host, undefined, "framing header Host must be filtered");
    assert.equal(agyPrev.httpRequest?.headers["Transfer-Encoding"], undefined, "framing header Transfer-Encoding must be filtered");
    const agyLive = await panel["packdeck.hook.test"]({ id: agyHttp.id, previewHash: agyPrev.previewHash, allowHttp: true });
    assert.equal(agyLive.httpStatus, 200);
    assert.equal(lastReqHeaders.authorization, "Bearer agy-secret");
    assert.equal(lastReqHeaders["x-agy-group"], "yes");
    assert.equal(lastReqHeaders["content-length"], String(Buffer.byteLength(lastReqBody, "utf8")));
    assert.equal(lastReqHeaders.host, `127.0.0.1:${port}`);

    const ocPrev = panel["packdeck.hook.preview"]({ id: ocHttp.id, allowHttp: true });
    assert.equal(ocPrev.httpRequest?.headers.Authorization, "[redacted]");
    assert.equal(ocPrev.httpRequest?.headers["X-OpenCode"], "jsonc-ok");
    await panel["packdeck.hook.test"]({ id: ocHttp.id, previewHash: ocPrev.previewHash, allowHttp: true });
    assert.equal(lastReqHeaders.authorization, "Bearer oc-secret");
    assert.equal(lastReqHeaders["x-opencode"], "jsonc-ok");

    const grokPrev = panel["packdeck.hook.preview"]({ id: grokHttp.id, allowHttp: true });
    assert.equal(grokPrev.httpRequest?.headers.Authorization, "[redacted]");
    assert.equal(grokPrev.httpRequest?.headers["X-Grok-Toml"], "inline-ok");
    await panel["packdeck.hook.test"]({ id: grokHttp.id, previewHash: grokPrev.previewHash, allowHttp: true });
    assert.equal(lastReqHeaders["x-grok-toml"], "inline-ok");

    const kimiPrev = panel["packdeck.hook.preview"]({ id: kimiHttp.id, allowHttp: true });
    assert.equal(kimiPrev.httpRequest?.headers.Authorization, "[redacted]");
    assert.equal(kimiPrev.httpRequest?.headers["X-Kimi-Header"], "from-toml-subtable");
    await panel["packdeck.hook.test"]({ id: kimiHttp.id, previewHash: kimiPrev.previewHash, allowHttp: true });
    assert.equal(lastReqHeaders["x-kimi-header"], "from-toml-subtable");

    // 6. Premature TCP close on HTTP 200 and flooded 200 JSON prefix never parse as allow;
    //    Antigravity user hooks fail open while Grok Build failClosed hooks fail closed.
    serverMode = "premature-close";
    const prematureRes = await panel["packdeck.hook.test"]({ id: agyHttp.id, previewHash: agyPrev.previewHash, allowHttp: true });
    assert.equal(prematureRes.verdict.kind, "fail-open", "premature close on HTTP 200 must never parse as allow");
    const grokPremature = await panel["packdeck.hook.test"]({ id: grokHttp.id, previewHash: grokPrev.previewHash, allowHttp: true });
    assert.equal(grokPremature.verdict.kind, "fail-closed", "premature close on fail-closed HTTP 200 must fail closed");

    serverMode = "flood-valid-json";
    const floodRes = await panel["packdeck.hook.test"]({ id: agyHttp.id, previewHash: agyPrev.previewHash, allowHttp: true });
    assert.equal(floodRes.outputLimitExceeded, true);
    assert.equal(floodRes.verdict.kind, "fail-open", "flooded HTTP 200 with valid JSON prefix must never parse as allow");
    const grokFlood = await panel["packdeck.hook.test"]({ id: grokHttp.id, previewHash: grokPrev.previewHash, allowHttp: true });
    assert.equal(grokFlood.outputLimitExceeded, true);
    assert.equal(grokFlood.verdict.kind, "fail-closed", "flooded fail-closed HTTP 200 with valid JSON prefix must fail closed");

    // 7. IPv6 metadata SSRF bypasses and trailing-dot metadata host are blocked
    for (const blocked of [
      "169.254.169.254",
      "[::ffff:169.254.169.254]",
      "[::ffff:a9fe:a9fe]",
      "::ffff:a9fe:a9fe",
      "[::169.254.169.254]",
      "[64:ff9b::169.254.169.254]",
      "[2002:a9fe:a9fe::1]",
      "fe80::1%eth0",
      "[fe80::1%25eth0]",
      "metadata.google.internal.",
      "METADATA.GOOGLE.INTERNAL..",
    ]) {
      assert.equal(isBlockedMetadataHost(blocked), true, `expected ${blocked} to be blocked as metadata host`);
    }
    assert.equal(isBlockedMetadataHost("127.0.0.1"), false);
    assert.equal(isBlockedMetadataHost("::1"), false);
    assert.equal(isBlockedMetadataHost("example.com"), false);

    // 8. Standalone hook under a symlinked root (like macOS /var/folders) previews and runs cleanly
    if (process.platform !== "win32") {
      const realParent = path.join(root, "real-parent");
      const linkParent = path.join(root, "link-parent");
      fs.mkdirSync(realParent, { recursive: true });
      fs.symlinkSync(realParent, linkParent);
      const symHomes = defaultHomes(linkParent);
      for (const dir of [symHomes.packdeck, symHomes.claude, symHomes.codex, symHomes.gemini, symHomes.grok, symHomes.copilot!]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const symScript = path.join(symHomes.copilot!, "hooks", "sym.mjs");
      writeExecutableScript(symScript, `${nodeLaunchLines}console.log(JSON.stringify({ permissionDecision: "allow" }));\n`);
      const symEngine = openTestEngine(symHomes, env);
      const symHook = symEngine.hooks({ harness: "copilot" })[0];
      const symPreview = symEngine.previewHookTest(symHook.id);
      assert.equal(symPreview.runnable, true, symPreview.refusedReason ?? "standalone hook under symlinked parent must be runnable");
      const symRun = await symEngine.runHookTest(symHook.id, { confirmed: true, previewHash: symPreview.previewHash });
      assert.equal(symRun.exitCode, 0);
      assert.equal(symRun.verdict.kind, "allow");
    }

    // 9. Verdict parser: null rewrites -> allow; non-string decisions & unrecognized Antigravity Stop -> invalid-json
    assert.equal(parseHookVerdict({ dialect: "claude", event: "PreToolUse", exitCode: 0, stdout: JSON.stringify({ updatedInput: null }), stderr: "" }).kind, "allow");
    assert.equal(parseHookVerdict({ dialect: "cursor", event: "beforeShellExecution", exitCode: 0, stdout: JSON.stringify({ permission: "allow", updated_input: null }), stderr: "" }).kind, "allow");
    const cursorMissingPerm = parseHookVerdict({ dialect: "cursor", event: "beforeShellExecution", exitCode: 0, stdout: JSON.stringify({ updated_input: null }), stderr: "" });
    assert.equal(cursorMissingPerm.kind, "invalid-json");
    assert.equal(cursorMissingPerm.blocksAction, true);
    assert.equal(parseHookVerdict({ dialect: "copilot", event: "preToolUse", exitCode: 0, stdout: JSON.stringify({ modifiedArgs: null }), stderr: "" }).kind, "allow");
    assert.equal(parseHookVerdict({ dialect: "claude", event: "PreToolUse", exitCode: 0, stdout: JSON.stringify({ decision: 123 }), stderr: "" }).kind, "invalid-json");
    assert.equal(parseHookVerdict({ dialect: "cursor", event: "beforeShellExecution", exitCode: 0, stdout: JSON.stringify({ permission: true }), stderr: "" }).kind, "invalid-json");
    assert.equal(parseHookVerdict({ dialect: "copilot", event: "preToolUse", exitCode: 0, stdout: JSON.stringify({ permissionDecision: [] }), stderr: "" }).kind, "invalid-json");
    assert.equal(parseHookVerdict({ dialect: "antigravity", event: "PreToolUse", exitCode: 0, stdout: JSON.stringify({ decision: null }), stderr: "" }).kind, "invalid-json");
    assert.equal(parseHookVerdict({ dialect: "antigravity", event: "Stop", exitCode: 0, stdout: JSON.stringify({ decision: "maybe" }), stderr: "" }).kind, "invalid-json");

    // 10. Abort-before-spawn race: aborting immediately after starting runHookTest still kills spawned child/grandchild cleanly
    if (process.platform !== "win32") {
      const racePidFile = path.join(root, "race-grand.pid");
      const raceScript = path.join(homes.claude, "hooks", "race-hang.mjs");
      writeExecutableScript(
        raceScript,
        `#!${process.execPath}
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(racePidFile)}, String(process.pid), "utf8");
setInterval(() => {}, 1000);
`,
      );
      fs.writeFileSync(
        path.join(homes.cursor!, "hooks.json"),
        JSON.stringify({ hooks: { beforeShellExecution: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${process.execPath}" "${raceScript}"` }] }] } }),
      );
      const raceHook = engine.hooks({ harness: "cursor" })[0];
      const racePreview = engine.previewHookTest(raceHook.id, { timeoutSec: 30 });
      // A command split at a space would start nothing, and the abort below would still report cancelled.
      assert.deepEqual(racePreview.argv, [process.execPath, raceScript]);
      const ac = new AbortController();
      const runP = engine.runHookTest(raceHook.id, {
        confirmed: true,
        previewHash: racePreview.previewHash,
        timeoutSec: 30,
        signal: ac.signal,
        stopGraceMs: 100,
      });
      // Abort on next microtask (before child spawn event fires)
      queueMicrotask(() => ac.abort());
      const raceRes = await runP;
      assert.equal(raceRes.cancelled, true);
      assert.equal(raceRes.verdict.kind, "cancelled");
      assert.equal(raceRes.scratchCleanedUp, true);
      if (fs.existsSync(racePidFile)) {
        const pid = Number(fs.readFileSync(racePidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 1) {
          assert.equal(isPidAlive(pid), false, `race child ${pid} must be dead after immediate abort`);
        }
      }
    }
  } finally {
    server.close();
    cleanup();
  }
});

test("refuses agent hooks (active, stashed, legacy stashed, explicit args, typeless prompt, TOML, and library) in preview, run, CLI, and guardrails without executing prompt text", async () => {
  const { root, homes, env, cleanup } = makeTempEnv();
  try {
    const markerDir = path.join(root, "markers");
    fs.mkdirSync(markerDir, { recursive: true });
    const marker = (name: string) => path.join(markerDir, `${name}.txt`);
    const touchCmd = (name: string) => `echo ran > ${JSON.stringify(marker(name))}`;

    const guardScript = path.join(homes.claude, "hooks", "allow.mjs");
    writeExecutableScript(guardScript, `${nodeLaunchLines}console.log(JSON.stringify({ decision: "allow" }));\n`);

    const activePrompt = `Verify all tests pass; ${touchCmd("active")}`;
    const upperPrompt = `Check style; ${touchCmd("upper")}`;
    const cmdFieldPrompt = `Verify plan; ${touchCmd("cmd-field")}`;
    const argsPrompt = `Verify build; ${touchCmd("args")}`;
    const typelessPrompt = `Check diff; ${touchCmd("typeless")}`;
    const toStashPrompt = `Check files; ${touchCmd("stashed")}`;
    const legacyJsonPrompt = `Verify deploy; ${touchCmd("legacy-json")}`;
    const tomlActivePrompt = `Verify shell; ${touchCmd("toml-active")}`;
    const tomlStashPrompt = `Check output; ${touchCmd("toml-stashed")}`;
    const legacyTomlPrompt = `Verify release; ${touchCmd("legacy-toml")}`;

    const claudeSettings = path.join(homes.claude, "settings.json");
    fs.writeFileSync(
      claudeSettings,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "agent", prompt: activePrompt }] },
            { matcher: "Glob", hooks: [{ type: "AGENT", prompt: upperPrompt }] },
            { matcher: "Grep", hooks: [{ type: "agent", command: cmdFieldPrompt }] },
            { matcher: "Edit", hooks: [{ type: "agent", prompt: argsPrompt, args: ["--strict"] }] },
            { matcher: "WebFetch", hooks: [{ prompt: typelessPrompt }] },
            { matcher: "Write", hooks: [{ type: "prompt", prompt: "Check write safety" }] },
            { matcher: "NotebookEdit", hooks: [{ type: "http", url: "http://127.0.0.1:9/hook", prompt: "ignored note" }] },
            { matcher: "Read", hooks: [{ type: "command", command: `"${process.execPath}" "${guardScript}"` }] },
          ],
          PostToolUse: [
            { matcher: "Write", hooks: [{ type: "agent", prompt: toStashPrompt }] },
          ],
        },
      }, null, 2),
    );

    const grokToml = path.join(homes.grok, "config.toml");
    fs.writeFileSync(
      grokToml,
      [
        "[[hooks.PreToolUse]]",
        'matcher = "Bash"',
        `hooks = [{ type = "agent", command = ${JSON.stringify(tomlActivePrompt)} }]`,
        "",
        "[[hooks.PostToolUse]]",
        'matcher = "Write"',
        `hooks = [{ type = "AGENT", command = ${JSON.stringify(tomlStashPrompt)} }]`,
        "",
      ].join("\n"),
    );

    // Simulate disabled-hooks.json entries written before hookSnapshot recorded prompt.
    fs.writeFileSync(
      path.join(homes.packdeck, "disabled-hooks.json"),
      JSON.stringify([
        {
          id: "claude:settings.json:Stop:11111111",
          harness: "claude",
          harnesses: ["claude"],
          rootId: "claude",
          sourceFile: claudeSettings,
          format: "json",
          event: "Stop",
          matcher: "*",
          entryJson: { type: "agent", prompt: legacyJsonPrompt },
          groupIndex: 0,
          hookIndex: 0,
          removedGroup: true,
          removedEvent: true,
          removedHooksContainer: false,
          beforeFileSha256: "0".repeat(64),
          afterFileSha256: "1".repeat(64),
          stashedAt: "2026-12-20T00:00:00.000Z",
          hookSnapshot: { name: `Stop:*:${legacyJsonPrompt}`, kind: "command", command: legacyJsonPrompt },
        },
        {
          id: "grok:config.toml:Stop:22222222",
          harness: "grok",
          harnesses: ["grok"],
          rootId: "grok",
          sourceFile: grokToml,
          format: "toml",
          event: "Stop",
          matcher: "*",
          tomlBlock: `[[hooks.Stop]]\nmatcher = "*"\nhooks = [{ type = "agent", command = ${JSON.stringify(legacyTomlPrompt)} }]\n`,
          tomlSplice: "block",
          removedGroup: true,
          removedEvent: true,
          beforeFileSha256: "2".repeat(64),
          afterFileSha256: "3".repeat(64),
          stashedAt: "2026-12-20T00:00:00.000Z",
          hookSnapshot: { name: `Stop:*:${legacyTomlPrompt}`, kind: "command", command: legacyTomlPrompt },
        },
      ], null, 2),
    );

    const packDir = path.join(root, "agent-hook-pack");
    fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
    fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "agent-hook-pack", version: "1.0.0" }));
    fs.writeFileSync(
      path.join(packDir, "hooks", "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "agent", prompt: `Verify; ${touchCmd("library")}` }] }] } }),
    );

    const engine = openTestEngine(homes, env);
    engine.add(packDir, []);

    const initial = engine.hooks();
    const jsonToStash = initial.find((h) => h.rootId === "claude" && h.event === "PostToolUse")!;
    const tomlToStash = initial.find((h) => h.rootId === "grok" && h.event === "PostToolUse")!;
    engine.toggleHook(jsonToStash.id, false);
    engine.toggleHook(tomlToStash.id, false);

    const hooks = engine.hooks();
    const agentCases = [
      ["active JSON agent", hooks.find((h) => h.rootId === "claude" && h.matcher === "Bash")!, 60_000],
      ["uppercase JSON AGENT", hooks.find((h) => h.rootId === "claude" && h.matcher === "Glob")!, 60_000],
      ["JSON agent with command field", hooks.find((h) => h.rootId === "claude" && h.matcher === "Grep")!, 60_000],
      ["JSON agent with explicit args", hooks.find((h) => h.rootId === "claude" && h.matcher === "Edit")!, 60_000],
      ["typeless prompt-only hook", hooks.find((h) => h.rootId === "claude" && h.matcher === "WebFetch")!, 60_000],
      ["stashed JSON agent", hooks.find((h) => h.rootId === "claude" && h.event === "PostToolUse" && h.stashed)!, 60_000],
      ["legacy stashed JSON agent", hooks.find((h) => h.id === "claude:settings.json:Stop:11111111")!, 60_000],
      ["active TOML agent", hooks.find((h) => h.rootId === "grok" && h.event === "PreToolUse")!, 5_000],
      ["stashed TOML agent", hooks.find((h) => h.rootId === "grok" && h.event === "PostToolUse" && h.stashed)!, 600_000],
      ["legacy stashed TOML agent", hooks.find((h) => h.id === "grok:config.toml:Stop:22222222")!, 600_000],
    ] as const;

    for (const [label, hook, expectedTimeoutMs] of agentCases) {
      assert.ok(hook, `missing hook for ${label}`);
      assert.equal(hook.prompt, true, `${label}: HookRecord must carry prompt: true`);
      const preview = engine.previewHookTest(hook.id);
      assert.equal(preview.runnable, false, `${label}: preview must not be runnable`);
      assert.match(preview.refusedReason ?? "", /Agent hooks are evaluated by an LLM/, `${label}: refusedReason`);
      assert.equal(preview.rawCommand, null, `${label}: rawCommand must be null`);
      assert.equal(preview.resolvedCommand, null, `${label}: resolvedCommand must be null`);
      assert.deepEqual(preview.argv, [], `${label}: argv must be empty`);
      assert.equal(preview.useShell, false, `${label}: useShell must be false`);
      assert.equal(preview.scriptPath, null, `${label}: scriptPath must be null`);
      assert.equal(preview.scriptSha256, null, `${label}: scriptSha256 must be null`);
      assert.equal(preview.timeoutMs, expectedTimeoutMs, `${label}: timeoutMs`);
      assert.ok(preview.warnings.includes(preview.refusedReason!), `${label}: warning must include refusedReason`);
      await assert.rejects(
        () => engine.runHookTest(hook.id, { confirmed: true, previewHash: preview.previewHash }),
        /Agent hooks are evaluated by an LLM/,
        `${label}: runHookTest must refuse even with matching previewHash`,
      );
      assert.throws(
        () => engine.saveHookGuardrail(hook.id, { name: "Block", expect: "deny", stdinJson: "{}" }),
        /Agent hooks are evaluated by an LLM/,
        `${label}: saveHookGuardrail must refuse`,
      );
    }

    const libAgent = hooks.find((h) => h.sourceKind === "library")!;
    const libPreview = engine.previewHookTest(libAgent.id);
    assert.equal(libPreview.runnable, false);
    assert.match(libPreview.refusedReason ?? "", /agent/i);
    await assert.rejects(() => engine.runHookTest(libAgent.id, { confirmed: true, previewHash: libPreview.previewHash }));

    for (const hook of [agentCases[0][1], agentCases[5][1], agentCases[6][1]]) {
      const cliJson = runCli(["hooks", "test", hook.id, "--json"], env);
      assert.equal(cliJson.status, 0, cliJson.stderr);
      const parsed = JSON.parse(cliJson.stdout);
      assert.equal(parsed.runnable, false);
      assert.deepEqual(parsed.argv, []);
      assert.equal(parsed.useShell, false);
      assert.equal(parsed.resolvedCommand, null);
      assert.match(parsed.refusedReason ?? "", /Agent hooks are evaluated by an LLM/);

      const cliText = runCli(["hooks", "test", hook.id], env);
      assert.equal(cliText.status, 0, cliText.stderr);
      assert.doesNotMatch(cliText.stdout, /^\s+command:/m);
      assert.doesNotMatch(cliText.stdout, /^\s+argv:/m);
      assert.match(cliText.stderr, /^refused: Agent hooks are evaluated by an LLM/m);
      assert.doesNotMatch(cliText.stderr, /Pass --run --preview-hash/);

      const cliRun = runCli(["hooks", "test", hook.id, "--run", "--preview-hash", parsed.previewHash], env);
      assert.notEqual(cliRun.status, 0);
      assert.match(cliRun.stderr, /Agent hooks are evaluated by an LLM/);

      const cliSave = runCli(["hooks", "test", hook.id, "--save-case", "Deny", "--expect", "deny", "--stdin", "{}"], env);
      assert.notEqual(cliSave.status, 0);
      assert.match(cliSave.stderr, /Agent hooks are evaluated by an LLM/);
    }

    const promptHook = hooks.find((h) => h.kind === "prompt")!;
    const promptPreview = engine.previewHookTest(promptHook.id);
    assert.equal(promptPreview.runnable, false);
    assert.match(promptPreview.refusedReason ?? "", /Prompt hooks are evaluated by an LLM/);

    const httpHook = hooks.find((h) => h.kind === "http")!;
    const httpPreview = engine.previewHookTest(httpHook.id);
    assert.equal(httpPreview.runnable, true);
    assert.equal(httpPreview.httpRequest?.dryRun, true);

    const cmdHook = hooks.find((h) => h.rootId === "claude" && h.matcher === "Read")!;
    const cmdPreview = engine.previewHookTest(cmdHook.id);
    assert.equal(cmdPreview.runnable, true);
    const cmdRes = await engine.runHookTest(cmdHook.id, { confirmed: true, previewHash: cmdPreview.previewHash });
    assert.equal(cmdRes.exitCode, 0);
    assert.equal(cmdRes.verdict.kind, "allow");

    const editedDoc = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
    const readEntry = editedDoc.hooks.PreToolUse.find((g: { matcher?: string }) => g.matcher === "Read");
    readEntry.hooks[0] = { type: "agent", prompt: readEntry.hooks[0].command };
    fs.writeFileSync(claudeSettings, JSON.stringify(editedDoc, null, 2));
    await assert.rejects(
      () => engine.runHookTest(cmdHook.id, { confirmed: true, previewHash: cmdPreview.previewHash }),
      /preview changed/i,
    );
    const afterEditPreview = engine.previewHookTest(cmdHook.id);
    assert.equal(afterEditPreview.runnable, false);
    assert.match(afterEditPreview.refusedReason ?? "", /Agent hooks are evaluated by an LLM/);

    assert.deepEqual(fs.readdirSync(markerDir), [], "no agent hook prompt text may ever execute");
    assert.equal(fs.existsSync(path.join(homes.packdeck, "approvals.json")), false);
  } finally {
    cleanup();
  }
});
