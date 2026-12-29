// Intent (PACK-1504): Test Run and packdeck hooks test must stop a hook at the time limit its agent documents for that
// event when the hook sets none, and at the agent's own maximum (with Packdeck's 600s safety cap where an agent
// documents no upper limit). Also covers Copilot's timeoutSec field precedence over timeout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  MAX_HOOK_TIMEOUT_MS,
  MIN_HOOK_TIMEOUT_MS,
  documentedHookTimeout,
  formatHookTimeout,
  resolveTimeoutMs,
  timeoutPresetOptions,
  type HookDialect,
} from "../src/hook-runner.ts";
import { defaultHomes } from "../src/paths.ts";
import type { HookKind } from "../src/types.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Expected defaults and agent-documented maxima typed directly from the six agents' official hook documentation
// (and Codex/Grok Build published source where their pages leave details to source), never derived from the code under test.
interface ExpectedTimeout {
  defaultMs: number;
  defaultDocumented: boolean;
  maxMs: number;
  maxFromAgent: boolean;
  warningEvent?: string;
}

const CAP = 600_000;

interface AgentDocSpec {
  // Event names in canonical spelling plus alternate spellings (snake_case, camelCase, Cursor aliases for Grok).
  events: Array<{ name: string; variants: string[]; expected: ExpectedTimeout }>;
  unknownExpected: ExpectedTimeout;
}

const DOC_SPECS: Record<HookDialect, AgentDocSpec> = {
  // https://learn.chatgpt.com/docs/hooks and openai/codex codex-rs/hooks/src/engine/discovery.rs
  codex: {
    events: [
      { name: "Interrupt", variants: ["Interrupt", "interrupt"], expected: { defaultMs: 1_000, defaultDocumented: true, maxMs: 3_000, maxFromAgent: true, warningEvent: "Interrupt" } },
      { name: "SessionEnd", variants: ["SessionEnd", "session_end", "sessionEnd"], expected: { defaultMs: 1_000, defaultDocumented: true, maxMs: 3_000, maxFromAgent: true, warningEvent: "SessionEnd" } },
      ...["PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop", "SubagentStop", "PermissionRequest", "PreCompact", "PostCompact", "SessionStart", "SubagentStart", "PreModelRequest", "PostModelRequest"].map((name) => ({
        name,
        variants: [name, toSnake(name)],
        expected: { defaultMs: 600_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
      })),
    ],
    unknownExpected: { defaultMs: 600_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
  },
  // https://code.claude.com/docs/en/hooks ("Timeouts" and "SessionEnd input")
  claude: {
    events: [
      { name: "SessionEnd", variants: ["SessionEnd", "session_end", "sessionEnd"], expected: { defaultMs: 1_500, defaultDocumented: true, maxMs: 60_000, maxFromAgent: true, warningEvent: "SessionEnd" } },
      { name: "MessageDisplay", variants: ["MessageDisplay", "message_display"], expected: { defaultMs: 10_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false } },
      ...["UserPromptSubmit", "Interrupt", "PreModelSwitch", "PostModelSwitch"].map((name) => ({
        name,
        variants: [name, toSnake(name)],
        expected: { defaultMs: 30_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
      })),
      ...[
        "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied",
        "UserPromptExpansion", "PreSkillShellCommand", "PostToolBatch", "Stop", "StopFailure",
        "SubagentStart", "SubagentStop", "TeammateIdle", "TaskCreated", "TaskCompleted",
        "ConfigChange", "Notification", "SessionStart", "Setup", "PreCompact", "PostCompact",
        "Elicitation", "ElicitationResult", "WorktreeCreate", "WorktreeRemove",
        "CwdChanged", "DirectoryAdded", "FileChanged", "InstructionsLoaded",
      ].map((name) => ({
        name,
        variants: [name, toSnake(name)],
        expected: { defaultMs: 600_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
      })),
    ],
    unknownExpected: { defaultMs: 600_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
  },
  // https://docs.x.ai/build/features/hooks and xai-org/grok-build xai-grok-hooks/src/{config,event}.rs
  grok: {
    events: [
      { name: "SessionEnd", variants: ["SessionEnd", "session_end", "sessionEnd"], expected: { defaultMs: 1_500, defaultDocumented: true, maxMs: 60_000, maxFromAgent: true, warningEvent: "SessionEnd" } },
      { name: "UserPromptSubmit", variants: ["UserPromptSubmit", "user_prompt_submit", "beforeSubmitPrompt"], expected: { defaultMs: 30_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false } },
      { name: "PostToolUse", variants: ["PostToolUse", "post_tool_use", "postToolUse", "afterShellExecution", "afterMCPExecution", "afterFileEdit", "afterAgentResponse", "afterAgentThought"], expected: { defaultMs: 600_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false } },
      { name: "Stop", variants: ["Stop", "stop"], expected: { defaultMs: 600_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false } },
      { name: "SubagentStop", variants: ["SubagentStop", "subagent_stop", "subagentStop", "SubagentEnd", "subagent_end", "subagentEnd"], expected: { defaultMs: 600_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false } },
      ...[
        "PreToolUse", "PostToolUseFailure", "PermissionDenied", "StopFailure", "StopCancelled",
        "Notification", "SubagentStart", "SessionStart", "PreCompact", "PostCompact",
      ].map((name) => ({
        name,
        variants: [name, toSnake(name), ...(name === "PreToolUse" ? ["beforeShellExecution", "beforeMCPExecution", "beforeReadFile"] : [])],
        expected: { defaultMs: 5_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
      })),
    ],
    unknownExpected: { defaultMs: 5_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
  },
  // https://docs.github.com/en/copilot/reference/hooks-reference
  copilot: {
    events: [
      "preToolUse", "postToolUse", "postToolUseFailure", "permissionRequest", "userPromptSubmitted",
      "userPromptTransformed", "sessionStart", "sessionEnd", "agentStop", "Stop", "subagentStop",
      "errorOccurred", "notification", "preCompact", "subagentStart",
    ].map((name) => ({
      name,
      variants: [name, toSnake(name)],
      expected: { defaultMs: 30_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
    })),
    unknownExpected: { defaultMs: 30_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
  },
  // https://antigravity.google/docs/hooks
  antigravity: {
    events: ["PreToolUse", "PostToolUse", "SessionStart", "PreInvocation", "PostInvocation", "Stop"].map((name) => ({
      name,
      variants: [name, toSnake(name)],
      expected: { defaultMs: 30_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
    })),
    unknownExpected: { defaultMs: 30_000, defaultDocumented: true, maxMs: CAP, maxFromAgent: false },
  },
  // https://cursor.com/docs/hooks ("platform default", no number documented -> Packdeck 30s fallback)
  cursor: {
    events: [
      "preToolUse", "beforeShellExecution", "beforeMCPExecution", "beforeReadFile", "beforeTabFileRead",
      "beforeSubmitPrompt", "subagentStart", "postToolUse", "postToolUseFailure", "subagentStop",
      "afterShellExecution", "afterMCPExecution", "afterFileEdit", "afterTabFileEdit",
      "afterAgentResponse", "afterAgentThought", "stop", "sessionStart", "sessionEnd", "preCompact", "workspaceOpen",
    ].map((name) => ({
      name,
      variants: [name, toSnake(name)],
      expected: { defaultMs: 30_000, defaultDocumented: false, maxMs: CAP, maxFromAgent: false },
    })),
    unknownExpected: { defaultMs: 30_000, defaultDocumented: false, maxMs: CAP, maxFromAgent: false },
  },
};

function toSnake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function expectedResult(
  dialect: HookDialect,
  exp: ExpectedTimeout,
  hookTimeoutSec: number | undefined,
  overrideSec: number | undefined,
  overrideMs: number | undefined,
) {
  let requested: number;
  let source: "override" | "hook" | "agent-default" | "fallback";
  if (overrideMs !== undefined) {
    requested = Math.round(overrideMs);
    source = "override";
  } else if (overrideSec !== undefined) {
    requested = Math.round(overrideSec * 1000);
    source = "override";
  } else if (typeof hookTimeoutSec === "number" && hookTimeoutSec > 0) {
    requested = Math.round(hookTimeoutSec * 1000);
    source = "hook";
  } else {
    requested = exp.defaultMs;
    source = exp.defaultDocumented ? "agent-default" : "fallback";
  }
  const clampedLow = requested < MIN_HOOK_TIMEOUT_MS;
  const clampedHigh = requested > exp.maxMs;
  const timeoutMs = clampedLow ? MIN_HOOK_TIMEOUT_MS : clampedHigh ? exp.maxMs : requested;
  const agent = agentName(dialect);
  return { timeoutMs, source, clamped: clampedLow || clampedHigh, clampedHigh, agent };
}

test("bounded check: documentedHookTimeout and resolveTimeoutMs match every agent's documented defaults and maxima", (t) => {
  const configInputs: Array<number | undefined> = [undefined, 0, -5, 0.05, 1, 1.5, 2, 3, 3.5, 5, 10, 30, 60, 61, 120, 300, 600, 601, 1000];
  const overrideInputs: Array<{ timeoutSec?: number; timeoutMs?: number }> = [
    {},
    { timeoutSec: 2 },
    { timeoutSec: 10 },
    { timeoutSec: 90 },
    { timeoutSec: 300 },
    { timeoutSec: 700 },
    { timeoutMs: 50 },
    { timeoutMs: 400 },
    { timeoutMs: 1500 },
  ];

  let cases = 0;
  for (const [dialect, spec] of Object.entries(DOC_SPECS) as Array<[HookDialect, AgentDocSpec]>) {
    const entries = [
      ...spec.events.flatMap((e) => e.variants.map((variant) => ({ variant, expected: e.expected }))),
      { variant: "CustomFutureEvent", expected: spec.unknownExpected },
    ];

    for (const { variant, expected } of entries) {
      const doc = documentedHookTimeout(dialect, variant);
      assert.equal(doc.defaultMs, expected.defaultMs, `${dialect} ${variant} defaultMs`);
      assert.equal(doc.defaultDocumented, expected.defaultDocumented, `${dialect} ${variant} defaultDocumented`);
      assert.equal(doc.maxMs, expected.maxMs, `${dialect} ${variant} maxMs`);
      assert.equal(doc.maxFromAgent, expected.maxFromAgent, `${dialect} ${variant} maxFromAgent`);

      const presets = timeoutPresetOptions(doc.maxMs);
      assert.ok(presets.length > 0 && presets.every((sec) => sec * 1000 <= doc.maxMs), `${dialect} ${variant} presets`);
      assert.equal(presets[presets.length - 1] * 1000, doc.maxMs, `${dialect} ${variant} max preset included`);

      for (const hookTimeout of configInputs) {
        for (const override of overrideInputs) {
          cases += 1;
          const got = resolveTimeoutMs(hookTimeout, { ...override, dialect, event: variant });
          const want = expectedResult(dialect, expected, hookTimeout, override.timeoutSec, override.timeoutMs);
          assert.equal(got.timeoutMs, want.timeoutMs, `${dialect} ${variant} cfg=${hookTimeout} ov=${JSON.stringify(override)}`);
          assert.equal(got.defaultMs, expected.defaultMs);
          assert.equal(got.maxMs, expected.maxMs);
          assert.equal(got.maxFromAgent, expected.maxFromAgent);
          assert.equal(got.source, want.source);
          assert.equal(got.clamped, want.clamped);
          if (want.clampedHigh) {
            assert.ok(got.warning, `expected high clamp warning for ${dialect} ${variant}`);
            if (expected.maxFromAgent) {
              assert.ok(
                got.warning.includes(`${want.agent}'s ${formatHookTimeout(expected.maxMs)} maximum for ${expected.warningEvent}`),
                `unexpected agent clamp warning: ${got.warning}`,
              );
            } else {
              assert.ok(
                got.warning.includes(`Packdeck's ${formatHookTimeout(expected.maxMs)} test maximum`),
                `unexpected Packdeck clamp warning: ${got.warning}`,
              );
            }
          } else if (!want.clamped) {
            assert.equal(got.warning, undefined);
          }
        }
      }
    }
  }

  // Claude Code handler-type defaults (command/http 600s, prompt 30s, agent 60s) with event overrides taking precedence.
  const claudeTypeCases: Array<[string, HookKind, boolean, number]> = [
    ["PreToolUse", "command", false, 600_000],
    ["PreToolUse", "http", false, 600_000],
    ["PreToolUse", "prompt", false, 30_000],
    ["PreToolUse", "command", true, 60_000],
    ["SessionEnd", "prompt", false, 1_500],
    ["SessionEnd", "command", true, 1_500],
    ["MessageDisplay", "prompt", false, 10_000],
    ["UserPromptSubmit", "command", true, 30_000],
  ];
  for (const [ev, kind, agentHook, wantMs] of claudeTypeCases) {
    cases += 1;
    const got = resolveTimeoutMs(undefined, { dialect: "claude", event: ev, kind, agentHook });
    assert.equal(got.timeoutMs, wantMs, `claude ${ev} ${kind} agent=${agentHook}`);
    assert.equal(got.source, "agent-default");
  }

  // Formatting preserves fractional seconds like 1.5s and uses ms below 1s.
  assert.equal(formatHookTimeout(1_500), "1.5s");
  assert.equal(formatHookTimeout(1_000), "1s");
  assert.equal(formatHookTimeout(600_000), "600s");
  assert.equal(formatHookTimeout(400), "400ms");
  assert.equal(DEFAULT_HOOK_TIMEOUT_MS, 30_000);
  assert.equal(MAX_HOOK_TIMEOUT_MS, 600_000);
  t.diagnostic(`${cases} cases`);
  assert.ok(cases >= 30_000, `expected >30,000 bounded cases, ran ${cases}`);
});

test("Copilot reads timeoutSec with precedence over timeout (including stashed hooks), while other agents ignore timeoutSec", (t) => {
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

  // Stashing a Copilot hook preserves its timeoutSec timeout on rescan.
  const bothHook = byTag("--both");
  engine.toggleHook(bothHook.id, false);
  const stashedPreview = engine.previewHookTest(bothHook.id);
  assert.equal(stashedPreview.hook.stashed, true);
  assert.equal(stashedPreview.timeoutMs, 4_000);

  // Claude Code ignores Copilot's timeoutSec field and uses its 600s PreToolUse default.
  const claudeHook = hooks.find((h) => h.rootId === "claude")!;
  assert.equal(claudeHook.timeout, undefined);
  assert.equal(engine.previewHookTest(claudeHook.id).timeoutMs, 600_000);
});

test("packdeck hooks test previews, clamps, and times out real hooks and saved guardrails at documented limits", (t) => {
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

  const listed = runCli(["hooks", "list", "--json"]);
  assert.equal(listed.status, 0, listed.stderr);
  const hooks = JSON.parse(listed.stdout) as Array<{ id: string; rootId: string; rawEvent?: string; command?: string; timeout?: number }>;

  const codexIntUnset = hooks.find((h) => h.rootId === "codex" && h.command?.includes("slow-deny"))!;
  const codexInt10 = hooks.find((h) => h.rootId === "codex" && h.timeout === 10)!;
  const claudeEndUnset = hooks.find((h) => h.rootId === "claude" && h.command?.includes("slow-allow"))!;
  const claudeEnd90 = hooks.find((h) => h.rootId === "claude" && h.timeout === 90)!;
  const grokStop300 = hooks.find((h) => h.rootId === "grok" && h.timeout === 300)!;
  const grokStop700 = hooks.find((h) => h.rootId === "grok" && h.timeout === 700)!;
  const copilotSec2 = hooks.find((h) => h.rootId === "copilot")!;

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

  const grok300Text = runCli(["hooks", "test", grokStop300.id]);
  assert.equal(grok300Text.status, 0, grok300Text.stderr);
  assert.match(grok300Text.stdout, /timeout:\s+300s \(max 600s\)/);

  const grok700Text = runCli(["hooks", "test", grokStop700.id]);
  assert.equal(grok700Text.status, 0, grok700Text.stderr);
  assert.match(grok700Text.stdout, /timeout:\s+600s \(max 600s\)/);
  assert.match(grok700Text.stderr, /Packdeck's 600s test maximum/);

  // Real runs cut off slow hooks at Codex 1s, Claude SessionEnd 1.5s, and Copilot timeoutSec 2s.
  for (const [label, hook, expectedMs] of [
    ["codex Interrupt 1s", codexIntUnset, 1_000],
    ["claude SessionEnd 1.5s", claudeEndUnset, 1_500],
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
