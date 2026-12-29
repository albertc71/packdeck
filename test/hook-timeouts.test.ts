// Intent (PACK-1504): Test Run and packdeck hooks test must stop a hook at the time limit its agent documents for that
// event when the hook sets none, and at the agent's own maximum (including Claude Code's 1.5s budget for plugin/pack
// SessionEnd hooks, and Packdeck's 600s safety cap where an agent documents no upper limit). Also covers Copilot's
// timeoutSec field precedence over timeout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { formatTimeoutLabel, timeoutPresetOptions } from "../desktop/src/panel/hub-shared.ts";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import type { HookDialect } from "../src/hook-runner.ts";
import { formatHookTimeout, resolveTimeoutMs } from "../src/hook-timeouts.ts";
import { defaultHomes } from "../src/paths.ts";
import type { HookKind, HookRecord } from "../src/types.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Expected defaults and agent-documented maxima typed directly from the six agents' official hook documentation
// (and Codex/Grok Build published source where their pages leave details to source), never derived from code under test.
interface DocRow {
  dialect: HookDialect;
  variant: string;
  defaultMs: number;
  maxMs: number;
  maxFromAgent: boolean;
  warningScope?: string;
  sourceKind?: HookRecord["sourceKind"];
}

function toSnake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function expandRows(
  dialect: HookDialect,
  events: readonly string[],
  defaultMs: number,
  maxMs: number,
  maxFromAgent: boolean,
  extra: { warningScope?: string; sourceKind?: HookRecord["sourceKind"]; extraVariants?: Record<string, string[]> } = {},
): DocRow[] {
  return events.flatMap((name) => {
    const variants = [...new Set([name, toSnake(name), ...(extra.extraVariants?.[name] ?? [])])];
    return variants.map((variant) => ({
      dialect,
      variant,
      defaultMs,
      maxMs,
      maxFromAgent,
      ...(extra.warningScope ? { warningScope: extra.warningScope } : {}),
      ...(extra.sourceKind ? { sourceKind: extra.sourceKind } : {}),
    }));
  });
}

const DOC_ROWS: DocRow[] = [
  // Codex: https://learn.chatgpt.com/docs/hooks and openai/codex codex-rs/hooks/src/engine/discovery.rs
  ...expandRows("codex", ["Interrupt"], 1_000, 3_000, true, { warningScope: "Interrupt" }),
  ...expandRows("codex", ["SessionEnd"], 1_000, 3_000, true, { warningScope: "SessionEnd", extraVariants: { SessionEnd: ["sessionEnd"] } }),
  ...expandRows("codex", [
    "PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop", "SubagentStop", "PermissionRequest",
    "PreCompact", "PostCompact", "SessionStart", "SubagentStart", "PreModelRequest", "PostModelRequest", "CustomFutureEvent",
  ], 600_000, 600_000, false),

  // Claude Code: https://code.claude.com/docs/en/hooks ("Timeouts" and "SessionEnd input")
  ...expandRows("claude", ["SessionEnd"], 1_500, 60_000, true, { warningScope: "SessionEnd", sourceKind: "installed", extraVariants: { SessionEnd: ["sessionEnd"] } }),
  ...expandRows("claude", ["SessionEnd"], 1_500, 1_500, true, { warningScope: "plugin SessionEnd", sourceKind: "library", extraVariants: { SessionEnd: ["sessionEnd"] } }),
  ...expandRows("claude", ["MessageDisplay"], 10_000, 600_000, false),
  ...expandRows("claude", ["UserPromptSubmit", "Interrupt", "PreModelSwitch", "PostModelSwitch"], 30_000, 600_000, false),
  ...expandRows("claude", [
    "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied",
    "UserPromptExpansion", "PreSkillShellCommand", "PostToolBatch", "Stop", "StopFailure",
    "SubagentStart", "SubagentStop", "TeammateIdle", "TaskCreated", "TaskCompleted",
    "ConfigChange", "Notification", "SessionStart", "Setup", "PreCompact", "PostCompact",
    "Elicitation", "ElicitationResult", "WorktreeCreate", "WorktreeRemove",
    "CwdChanged", "DirectoryAdded", "FileChanged", "InstructionsLoaded", "CustomFutureEvent",
  ], 600_000, 600_000, false),

  // Grok Build terminal: https://docs.x.ai/build/features/hooks and xai-org/grok-build xai-grok-hooks/src/{config,event}.rs
  ...expandRows("grok", ["SessionEnd"], 1_500, 60_000, true, { warningScope: "SessionEnd", extraVariants: { SessionEnd: ["sessionEnd"] } }),
  ...expandRows("grok", ["UserPromptSubmit"], 30_000, 600_000, false, { extraVariants: { UserPromptSubmit: ["beforeSubmitPrompt"] } }),
  ...expandRows("grok", ["PostToolUse"], 600_000, 600_000, false, {
    extraVariants: { PostToolUse: ["postToolUse", "afterShellExecution", "afterMCPExecution", "afterFileEdit", "afterAgentResponse", "afterAgentThought"] },
  }),
  ...expandRows("grok", ["Stop"], 600_000, 600_000, false),
  ...expandRows("grok", ["SubagentStop"], 600_000, 600_000, false, {
    extraVariants: { SubagentStop: ["subagentStop", "SubagentEnd", "subagent_end", "subagentEnd"] },
  }),
  ...expandRows("grok", [
    "PreToolUse", "PostToolUseFailure", "PermissionDenied", "StopFailure", "StopCancelled",
    "Notification", "SubagentStart", "SessionStart", "PreCompact", "PostCompact", "CustomFutureEvent",
  ], 5_000, 600_000, false, {
    extraVariants: { PreToolUse: ["beforeShellExecution", "beforeMCPExecution", "beforeReadFile"] },
  }),

  // GitHub Copilot CLI: https://docs.github.com/en/copilot/reference/hooks-reference
  ...expandRows("copilot", [
    "preToolUse", "postToolUse", "postToolUseFailure", "permissionRequest", "userPromptSubmitted",
    "userPromptTransformed", "sessionStart", "sessionEnd", "agentStop", "Stop", "subagentStop",
    "errorOccurred", "notification", "preCompact", "subagentStart", "CustomFutureEvent",
  ], 30_000, 600_000, false),

  // Antigravity: https://antigravity.google/docs/hooks
  ...expandRows("antigravity", [
    "PreToolUse", "PostToolUse", "SessionStart", "PreInvocation", "PostInvocation", "Stop", "CustomFutureEvent",
  ], 30_000, 600_000, false),

  // Grok Build desktop (Cursor): https://cursor.com/docs/hooks ("platform default" -> Packdeck 30s fallback)
  ...expandRows("cursor", [
    "preToolUse", "beforeShellExecution", "beforeMCPExecution", "beforeReadFile", "beforeTabFileRead",
    "beforeSubmitPrompt", "subagentStart", "postToolUse", "postToolUseFailure", "subagentStop",
    "afterShellExecution", "afterMCPExecution", "afterFileEdit", "afterTabFileEdit",
    "afterAgentResponse", "afterAgentThought", "stop", "sessionStart", "sessionEnd", "preCompact",
    "workspaceOpen", "CustomFutureEvent",
  ], 30_000, 600_000, false),
];

test("bounded check: resolveTimeoutMs matches every agent's documented defaults, maxima, precedence and clamping", (t) => {
  let cases = 0;
  for (const row of DOC_ROWS) {
    const baseOpts = { dialect: row.dialect, event: row.variant, ...(row.sourceKind ? { sourceKind: row.sourceKind } : {}) };

    // 1. Unset hook timeout uses the documented default with no warning.
    cases += 1;
    assert.deepEqual(resolveTimeoutMs(undefined, baseOpts), {
      timeoutMs: row.defaultMs,
      maxMs: row.maxMs,
      maxFromAgent: row.maxFromAgent,
      fromHook: false,
    }, `${row.dialect} ${row.variant} unset`);

    // 2. Configured timeout equal to the maximum stays unclamped.
    cases += 1;
    assert.deepEqual(resolveTimeoutMs(row.maxMs / 1000, baseOpts), {
      timeoutMs: row.maxMs,
      maxMs: row.maxMs,
      maxFromAgent: row.maxFromAgent,
      fromHook: true,
    }, `${row.dialect} ${row.variant} at max`);

    // 3. Configured timeout and override above the maximum clamp with the right attribution.
    const overSec = row.maxMs / 1000 + 10;
    const expectedWarning = row.maxFromAgent
      ? `${agentName(row.dialect)}'s ${formatHookTimeout(row.maxMs)} maximum for ${row.warningScope}`
      : `Packdeck's ${formatHookTimeout(row.maxMs)} test maximum`;

    cases += 1;
    const clampedHook = resolveTimeoutMs(overSec, baseOpts);
    assert.equal(clampedHook.timeoutMs, row.maxMs, `${row.dialect} ${row.variant} over-max hook`);
    assert.equal(clampedHook.maxMs, row.maxMs);
    assert.equal(clampedHook.maxFromAgent, row.maxFromAgent);
    assert.equal(clampedHook.fromHook, true);
    assert.ok(clampedHook.warning?.includes(expectedWarning), `unexpected hook warning: ${clampedHook.warning}`);

    cases += 1;
    const clampedOverride = resolveTimeoutMs(undefined, { ...baseOpts, timeoutSec: overSec });
    assert.equal(clampedOverride.timeoutMs, row.maxMs, `${row.dialect} ${row.variant} over-max override`);
    assert.equal(clampedOverride.fromHook, false);
    assert.ok(clampedOverride.warning?.includes(expectedWarning), `unexpected override warning: ${clampedOverride.warning}`);
  }

  // Literal precedence, rounding, floor (100ms), invalid inputs, and Claude handler-type defaults.
  const literalRows: Array<{
    label: string;
    hookTimeout: number | undefined;
    options: Parameters<typeof resolveTimeoutMs>[1];
    timeoutMs: number;
    maxMs: number;
    maxFromAgent: boolean;
    fromHook: boolean;
    warning?: RegExp;
  }> = [
    {
      label: "timeoutMs beats timeoutSec and hookTimeout",
      hookTimeout: 20,
      options: { dialect: "codex", event: "PreToolUse", timeoutSec: 15, timeoutMs: 400 },
      timeoutMs: 400, maxMs: 600_000, maxFromAgent: false, fromHook: false,
    },
    {
      label: "timeoutSec beats hookTimeout",
      hookTimeout: 20,
      options: { dialect: "codex", event: "Interrupt", timeoutSec: 2 },
      timeoutMs: 2_000, maxMs: 3_000, maxFromAgent: true, fromHook: false,
    },
    {
      label: "hookTimeout of 0 falls back to agent default",
      hookTimeout: 0,
      options: { dialect: "grok", event: "PreToolUse" },
      timeoutMs: 5_000, maxMs: 600_000, maxFromAgent: false, fromHook: false,
    },
    {
      label: "negative hookTimeout falls back to agent default",
      hookTimeout: -5,
      options: { dialect: "codex", event: "Interrupt" },
      timeoutMs: 1_000, maxMs: 3_000, maxFromAgent: true, fromHook: false,
    },
    {
      label: "sub-100ms override raises to 100ms floor",
      hookTimeout: undefined,
      options: { dialect: "codex", event: "Interrupt", timeoutMs: 50 },
      timeoutMs: 100, maxMs: 3_000, maxFromAgent: true, fromHook: false, warning: /below minimum; raised to 100ms/,
    },
    {
      label: "sub-100ms hookTimeout raises to 100ms floor",
      hookTimeout: 0.05,
      options: { dialect: "grok", event: "PreToolUse" },
      timeoutMs: 100, maxMs: 600_000, maxFromAgent: false, fromHook: true, warning: /below minimum; raised to 100ms/,
    },
    {
      label: "fractional 3.5s on Codex Interrupt names 3.5s in clamp warning",
      hookTimeout: 3.5,
      options: { dialect: "codex", event: "Interrupt" },
      timeoutMs: 3_000, maxMs: 3_000, maxFromAgent: true, fromHook: true, warning: /Timeout 3\.5s exceeds Codex's 3s maximum for Interrupt/,
    },
    {
      label: "Claude library SessionEnd timeout 10 clamps to 1.5s",
      hookTimeout: 10,
      options: { dialect: "claude", event: "SessionEnd", sourceKind: "library" },
      timeoutMs: 1_500, maxMs: 1_500, maxFromAgent: true, fromHook: true, warning: /Timeout 10s exceeds Claude Code's 1\.5s maximum for plugin SessionEnd; clamped to 1\.5s/,
    },
    {
      label: "Claude installed SessionEnd timeout 10 stays unclamped",
      hookTimeout: 10,
      options: { dialect: "claude", event: "SessionEnd", sourceKind: "installed" },
      timeoutMs: 10_000, maxMs: 60_000, maxFromAgent: true, fromHook: true,
    },
    {
      label: "Claude library PreToolUse timeout 10 stays unclamped",
      hookTimeout: 10,
      options: { dialect: "claude", event: "PreToolUse", sourceKind: "library" },
      timeoutMs: 10_000, maxMs: 600_000, maxFromAgent: false, fromHook: true,
    },
    {
      label: "Grok library SessionEnd timeout 10 stays unclamped (60s cap)",
      hookTimeout: 10,
      options: { dialect: "grok", event: "SessionEnd", sourceKind: "library" },
      timeoutMs: 10_000, maxMs: 60_000, maxFromAgent: true, fromHook: true,
    },
    {
      label: "Claude command PreToolUse defaults to 600s",
      hookTimeout: undefined,
      options: { dialect: "claude", event: "PreToolUse", kind: "command" as HookKind },
      timeoutMs: 600_000, maxMs: 600_000, maxFromAgent: false, fromHook: false,
    },
    {
      label: "Claude HTTP PreToolUse defaults to 600s",
      hookTimeout: undefined,
      options: { dialect: "claude", event: "PreToolUse", kind: "http" as HookKind },
      timeoutMs: 600_000, maxMs: 600_000, maxFromAgent: false, fromHook: false,
    },
    {
      label: "Claude prompt PreToolUse defaults to 30s",
      hookTimeout: undefined,
      options: { dialect: "claude", event: "PreToolUse", kind: "prompt" as HookKind },
      timeoutMs: 30_000, maxMs: 600_000, maxFromAgent: false, fromHook: false,
    },
    {
      label: "Claude agent PreToolUse defaults to 60s",
      hookTimeout: undefined,
      options: { dialect: "claude", event: "PreToolUse", kind: "command" as HookKind, agentHook: true },
      timeoutMs: 60_000, maxMs: 600_000, maxFromAgent: false, fromHook: false,
    },
    {
      label: "Claude event default overrides prompt/agent handler default",
      hookTimeout: undefined,
      options: { dialect: "claude", event: "MessageDisplay", kind: "prompt" as HookKind },
      timeoutMs: 10_000, maxMs: 600_000, maxFromAgent: false, fromHook: false,
    },
    {
      label: "Claude SessionEnd overrides agent handler default",
      hookTimeout: undefined,
      options: { dialect: "claude", event: "SessionEnd", kind: "command" as HookKind, agentHook: true },
      timeoutMs: 1_500, maxMs: 60_000, maxFromAgent: true, fromHook: false,
    },
  ];

  for (const row of literalRows) {
    cases += 1;
    const got = resolveTimeoutMs(row.hookTimeout, row.options);
    assert.equal(got.timeoutMs, row.timeoutMs, row.label);
    assert.equal(got.maxMs, row.maxMs, row.label);
    assert.equal(got.maxFromAgent, row.maxFromAgent, row.label);
    assert.equal(got.fromHook, row.fromHook, row.label);
    if (row.warning) assert.match(got.warning ?? "", row.warning, row.label);
    else assert.equal(got.warning, undefined, row.label);
  }

  assert.throws(() => resolveTimeoutMs(undefined, { dialect: "claude", event: "PreToolUse", timeoutSec: 0 }), /positive/i);
  assert.throws(() => resolveTimeoutMs(undefined, { dialect: "claude", event: "PreToolUse", timeoutMs: -5 }), /positive/i);
  assert.throws(() => resolveTimeoutMs(undefined, { dialect: "claude", event: "PreToolUse", timeoutSec: Number.NaN }), /positive/i);

  assert.deepEqual(timeoutPresetOptions(1_500), [1]);
  assert.deepEqual(timeoutPresetOptions(3_000), [1, 3]);
  assert.deepEqual(timeoutPresetOptions(60_000), [1, 3, 5, 15, 30, 60]);
  assert.deepEqual(timeoutPresetOptions(600_000), [1, 3, 5, 15, 30, 60, 120, 300, 600]);

  for (const fmt of [formatHookTimeout, formatTimeoutLabel]) {
    assert.equal(fmt(1_500), "1.5s");
    assert.equal(fmt(1_000), "1s");
    assert.equal(fmt(600_000), "600s");
    assert.equal(fmt(400), "400ms");
  }
  t.diagnostic(`${cases} bounded cases`);
});

test("Copilot reads timeoutSec with precedence over timeout (including older stashed entries), while other agents ignore timeoutSec", (t) => {
  const dir = scratchFolder(t, "packdeck-timeouts-copilot-");
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  const script = path.join(dir, "fast.mjs");
  fs.writeFileSync(script, 'console.log(JSON.stringify({ permissionDecision: "allow" }));\n');
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;

  fs.mkdirSync(homes.copilot!, { recursive: true });
  fs.writeFileSync(path.join(homes.copilot!, "hooks.json"), JSON.stringify({
    version: 1,
    hooks: {
      preToolUse: [
        { type: "command", command: cmd, timeoutSec: 2 },
        { type: "command", command: `${cmd} --both`, timeoutSec: 4, timeout: 20 },
        { type: "command", command: `${cmd} --alias`, timeout: 12 },
        { type: "command", command: `${cmd} --zero-sec`, timeoutSec: 0, timeout: 20 },
        { type: "command", command: `${cmd} --unset` },
      ],
    },
  }, null, 2));

  fs.mkdirSync(homes.claude, { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: cmd, timeoutSec: 2 }] }],
    },
  }, null, 2));

  const engine = openEngine({
    home: homes.packdeck,
    homes,
    crewEnv: { ...stripAgentEnv(), HOME: dir, USERPROFILE: dir, PACKDECK_REGISTER_CLI: "0" },
    allowRoots: [dir],
    registerWithCli: false,
  });

  const hooks = engine.hooks();
  const copilotHooks = hooks.filter((h) => h.rootId === "copilot");
  assert.equal(copilotHooks.length, 5);
  const byTag = (tag: string) => copilotHooks.find((h) => (tag ? h.command?.includes(tag) : !h.command?.includes("--")))!;

  assert.equal(engine.previewHookTest(byTag("").id).timeoutMs, 2_000);
  assert.equal(engine.previewHookTest(byTag("--both").id).timeoutMs, 4_000);
  assert.equal(engine.previewHookTest(byTag("--alias").id).timeoutMs, 12_000);
  assert.equal(engine.previewHookTest(byTag("--zero-sec").id).timeoutMs, 30_000);
  assert.equal(engine.previewHookTest(byTag("--unset").id).timeoutMs, 30_000);

  // Simulate an older Packdeck stash record whose hookSnapshot kept timeout: 20 while entryJson had timeoutSec: 4.
  const bothHook = byTag("--both");
  engine.toggleHook(bothHook.id, false);
  const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
  const stashed = JSON.parse(fs.readFileSync(stashFile, "utf8")) as Array<{
    id: string;
    hookSnapshot: { timeout?: number };
    entryJson?: Record<string, unknown>;
  }>;
  const entry = stashed.find((item) => item.id === bothHook.id)!;
  entry.hookSnapshot.timeout = 20;
  fs.writeFileSync(stashFile, JSON.stringify(stashed, null, 2));

  const stashedPreview = engine.previewHookTest(bothHook.id);
  assert.equal(stashedPreview.hook.stashed, true);
  assert.equal(stashedPreview.timeoutMs, 4_000);

  // Claude Code ignores Copilot's timeoutSec field and uses its 600s PreToolUse default.
  const claudeHook = hooks.find((h) => h.rootId === "claude")!;
  assert.equal(claudeHook.timeout, undefined);
  assert.equal(engine.previewHookTest(claudeHook.id).timeoutMs, 600_000);
});

test("packdeck hooks test previews, clamps, and times out real hooks, pack SessionEnd hooks, and saved guardrails", (t) => {
  const dir = scratchFolder(t, "packdeck-timeouts-cli-");
  const env = {
    ...stripAgentEnv(process.env),
    HOME: dir,
    USERPROFILE: dir,
    PACKDECK_HOME: path.join(dir, ".packdeck"),
    PACKDECK_REGISTER_CLI: "0",
    PACKDECK_GROK_SYSTEM_DIR: path.join(dir, "etc-grok"),
  };
  const runCli = (args: string[]) => spawnSync(process.execPath, [path.join(process.cwd(), "src/bin.js"), ...args], {
    cwd: dir,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });

  // Sleep 5s so even a busy machine never finishes before the 1s / 1.5s / 2s timeouts fire.
  const slowDeny = path.join(dir, "slow-deny.mjs");
  fs.writeFileSync(slowDeny, 'setTimeout(() => { process.stderr.write("Slow guard\\n"); process.exit(2); }, 5000);\n');
  const slowAllow = path.join(dir, "slow-allow.mjs");
  fs.writeFileSync(slowAllow, 'setTimeout(() => { process.stdout.write(JSON.stringify({ permissionDecision: "allow" }) + "\\n"); process.exit(0); }, 5000);\n');
  const fast = path.join(dir, "fast.mjs");
  fs.writeFileSync(fast, 'process.stdout.write(JSON.stringify({ continue: true }) + "\\n");\n');
  const cmd = (script: string) => `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;

  fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".codex", "hooks.json"), JSON.stringify({
    hooks: {
      Interrupt: [
        { hooks: [{ type: "command", command: cmd(slowDeny) }] },
        { hooks: [{ type: "command", command: cmd(fast), timeout: 10 }] },
      ],
    },
  }));
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({
    hooks: {
      SessionEnd: [
        { hooks: [{ type: "command", command: cmd(slowAllow) }] },
        { hooks: [{ type: "command", command: cmd(fast), timeout: 90 }] },
      ],
    },
  }));
  fs.mkdirSync(path.join(dir, ".grok", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".grok", "hooks", "stop.json"), JSON.stringify({
    hooks: {
      Stop: [
        { hooks: [{ type: "command", command: cmd(fast), timeout: 300 }] },
        { hooks: [{ type: "command", command: cmd(fast), timeout: 700 }] },
      ],
    },
  }));
  fs.mkdirSync(path.join(dir, ".copilot"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".copilot", "hooks.json"), JSON.stringify({
    version: 1,
    hooks: { preToolUse: [{ type: "command", command: cmd(slowAllow), timeoutSec: 2 }] },
  }));

  // Library pack with a Claude Code SessionEnd hook setting timeout: 10; plugin SessionEnd hooks stay capped at 1.5s.
  const packDir = path.join(dir, "sources", "session-end-pack");
  fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "skills", "demo"), { recursive: true });
  fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "session-end-pack", version: "1.0.0" }));
  fs.writeFileSync(path.join(packDir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\nBody\n");
  fs.writeFileSync(path.join(packDir, "hooks", "end.mjs"), 'setTimeout(() => { process.stdout.write(JSON.stringify({ continue: true }) + "\\n"); process.exit(0); }, 5000);\n');
  fs.writeFileSync(path.join(packDir, "hooks", "hooks.json"), JSON.stringify({
    hooks: {
      SessionEnd: [{ hooks: [{ type: "command", command: `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/end.mjs"`, timeout: 10 }] }],
    },
  }));
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  const engine = openEngine({ home: homes.packdeck, homes, crewEnv: env, allowRoots: [dir], registerWithCli: false });
  engine.add(packDir, []);

  const listed = runCli(["hooks", "list", "--json"]);
  assert.equal(listed.status, 0, listed.stderr);
  const hooks = JSON.parse(listed.stdout) as Array<{ id: string; rootId: string; sourceKind: string; rawEvent?: string; command?: string; timeout?: number }>;

  const codexIntUnset = hooks.find((h) => h.rootId === "codex" && h.command?.includes("slow-deny"))!;
  const codexInt10 = hooks.find((h) => h.rootId === "codex" && h.timeout === 10)!;
  const claudeEndUnset = hooks.find((h) => h.rootId === "claude" && h.sourceKind === "installed" && h.command?.includes("slow-allow"))!;
  const claudeEnd90 = hooks.find((h) => h.rootId === "claude" && h.timeout === 90)!;
  const packSessionEnd = hooks.find((h) => h.sourceKind === "library" && h.rawEvent === "SessionEnd")!;
  const grokStop300 = hooks.find((h) => h.rootId === "grok" && h.timeout === 300)!;
  const grokStop700 = hooks.find((h) => h.rootId === "grok" && h.timeout === 700)!;
  const copilotSec2 = hooks.find((h) => h.rootId === "copilot")!;
  assert.ok(packSessionEnd, "expected library SessionEnd hook");

  // Text preview shows exact agent maxima and non-rounded 1.5s.
  const codexText = runCli(["hooks", "test", codexIntUnset.id]);
  assert.equal(codexText.status, 0, codexText.stderr);
  assert.match(codexText.stdout, /timeout:\s+1s \(Codex max 3s\)/);

  const codexClampText = runCli(["hooks", "test", codexInt10.id]);
  assert.equal(codexClampText.status, 0, codexClampText.stderr);
  assert.match(codexClampText.stdout, /timeout:\s+3s \(Codex max 3s\)/);
  assert.match(codexClampText.stderr, /Codex's 3s maximum for Interrupt/);

  const claudeText = runCli(["hooks", "test", claudeEndUnset.id]);
  assert.equal(claudeText.status, 0, claudeText.stderr);
  assert.match(claudeText.stdout, /timeout:\s+1\.5s \(Claude Code max 60s\)/);

  const claudeClampText = runCli(["hooks", "test", claudeEnd90.id]);
  assert.equal(claudeClampText.status, 0, claudeClampText.stderr);
  assert.match(claudeClampText.stdout, /timeout:\s+60s \(Claude Code max 60s\)/);
  assert.match(claudeClampText.stderr, /Claude Code's 60s maximum for SessionEnd/);

  const packEndText = runCli(["hooks", "test", packSessionEnd.id]);
  assert.equal(packEndText.status, 0, packEndText.stderr);
  assert.match(packEndText.stdout, /timeout:\s+1\.5s \(Claude Code max 1\.5s\)/);
  assert.match(packEndText.stderr, /Claude Code's 1\.5s maximum for plugin SessionEnd/);

  const packEndGrok = runCli(["hooks", "test", packSessionEnd.id, "--dialect", "grok", "--json"]);
  assert.equal(packEndGrok.status, 0, packEndGrok.stderr);
  const packEndGrokParsed = JSON.parse(packEndGrok.stdout);
  assert.equal(packEndGrokParsed.timeoutMs, 10_000);
  assert.equal(packEndGrokParsed.timeoutClamped, false);

  const grok300Text = runCli(["hooks", "test", grokStop300.id]);
  assert.equal(grok300Text.status, 0, grok300Text.stderr);
  assert.match(grok300Text.stdout, /timeout:\s+300s \(max 600s\)/);

  const grok700Text = runCli(["hooks", "test", grokStop700.id]);
  assert.equal(grok700Text.status, 0, grok700Text.stderr);
  assert.match(grok700Text.stdout, /timeout:\s+600s \(max 600s\)/);
  assert.match(grok700Text.stderr, /Packdeck's 600s test maximum/);

  // Real runs cut off slow hooks at Codex 1s, Claude SessionEnd 1.5s, pack SessionEnd 1.5s, and Copilot timeoutSec 2s.
  for (const [label, hook, expectedMs] of [
    ["codex Interrupt 1s", codexIntUnset, 1_000],
    ["claude SessionEnd 1.5s", claudeEndUnset, 1_500],
    ["claude pack SessionEnd 1.5s", packSessionEnd, 1_500],
    ["copilot timeoutSec 2s", copilotSec2, 2_000],
  ] as const) {
    const prev = runCli(["hooks", "test", hook.id, "--json"]);
    assert.equal(prev.status, 0, `${label}: ${prev.stderr}`);
    const parsed = JSON.parse(prev.stdout);
    assert.equal(parsed.timeoutMs, expectedMs, label);
    const ran = runCli(["hooks", "test", hook.id, "--run", "--preview-hash", parsed.previewHash, "--json"]);
    assert.equal(ran.status, 0, `${label} run: ${ran.stderr}`);
    const result = JSON.parse(ran.stdout);
    assert.equal(result.timedOut, true, `${label} should time out`);
    assert.equal(result.verdict.kind, "fail-open", label);
    assert.ok(result.durationMs < 4500, `${label} ran too long (${result.durationMs}ms)`);
  }

  // Saved guardrail on Codex Interrupt stops the 5s denying script at 1s and fails instead of passing under 30s.
  const saved = runCli(["hooks", "test", codexIntUnset.id, "--save-case", "Slow interrupt", "--expect", "deny"]);
  assert.equal(saved.status, 0, saved.stderr);
  const gPrev = runCli(["hooks", "test", codexIntUnset.id, "--verify", "--json"]);
  assert.equal(gPrev.status, 0, gPrev.stderr);
  const gReview = JSON.parse(gPrev.stdout);
  assert.equal(gReview.cases[0].preview.timeoutMs, 1_000);
  const gRun = runCli(["hooks", "test", codexIntUnset.id, "--verify", "--run", "--preview-hash", gReview.previewHash, "--json"]);
  assert.equal(gRun.status, 1, "timed-out guardrail must exit 1");
  const gResults = JSON.parse(gRun.stdout);
  assert.equal(gResults[0].passed, false);
  assert.equal(gResults[0].actual, "fail-open");
});
