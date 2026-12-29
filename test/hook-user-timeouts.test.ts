import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { type HookDialect, type HookTestOptions } from "../src/hook-runner.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

const CLAUDE_TIMEOUT = "CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS";
const GROK_TIMEOUT = "GROK_SESSION_END_HOOKS_TIMEOUT_MS";

function sessionHooks(t: TestContext) {
  const dir = scratchFolder(t, "packdeck-user-hook-timeouts-");
  const homes = { ...defaultHomes(dir), grokSystem: path.join(dir, "etc-grok") };
  const env = { ...fileOnlyEnv(dir), [CLAUDE_TIMEOUT]: "8000", [GROK_TIMEOUT]: "2500" };
  const write = (file: string, contents: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  const script = path.join(homes.claude, "hooks", "flush-session.mjs");
  const body = 'console.log(JSON.stringify({ continue: true }));\n';
  write(script, body);
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const config = (value?: unknown) => ({
    ...(value === undefined ? {} : { env: { [CLAUDE_TIMEOUT]: value } }),
    hooks: { SessionEnd: [
      { hooks: [{ type: "command", command }] },
      { hooks: [{ type: "command", command: `${command} --flush-all`, timeout: 3 }] },
    ] },
  });
  const settings = path.join(homes.claude, "settings.json");
  const setBudget = (value?: unknown) => write(settings, JSON.stringify(config(value), null, 2));
  setBudget("4200");

  const pack = path.join(dir, "session-report");
  write(path.join(pack, ".claude-plugin", "plugin.json"), '{"name":"session-report"}');
  write(path.join(pack, "hooks", "flush-session.mjs"), body);
  write(path.join(pack, "hooks", "hooks.json"), JSON.stringify({ hooks: {
    SessionEnd: [{ hooks: [{ type: "command", command: `"${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/flush-session.mjs"`, timeout: 10 }] }],
  } }));

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], crewEnv: env, registerWithCli: false });
  engine.add(pack, []);
  const hooks = engine.hooks();
  const installed = hooks.find((hook) => hook.rootId === "claude" && hook.timeout === undefined)!;
  const perHook = hooks.find((hook) => hook.rootId === "claude" && hook.timeout === 3)!;
  const plugin = hooks.find((hook) => hook.sourceKind === "library" && hook.event === "SessionEnd")!;
  return { engine, setBudget, env, installed, perHook, plugin };
}

// Intent: follow the selected harness's documented user timeout override, without changing unrelated events or harnesses.
test("user budgets stay with the selected harness and SessionEnd event", (t) => {
  const { engine, env, installed, perHook, plugin } = sessionHooks(t);
  const check = (dialect: HookDialect, event: string, hookId: string, expected: [number, number, number], options?: HookTestOptions) => {
    const { timeoutMs, timeoutBaseMs, timeoutMaxMs } = engine.previewHookTest(hookId, { dialect, event, ...options });
    assert.deepEqual([timeoutMs, timeoutBaseMs, timeoutMaxMs], expected, `${dialect} ${event}: effective, base, maximum`);
  };

  for (const [dialect, endEvent, endDefault, endMax, otherDefault] of [
    ["claude", "session_end", 4_200, 4_200, 600_000],
    ["grok", "session_end", 2_500, 60_000, 5_000],
    ["codex", "session_end", 1_000, 3_000, 600_000],
    ["antigravity", "SessionEnd", 30_000, 600_000, 30_000],
    ["copilot", "sessionEnd", 30_000, 600_000, 30_000],
    ["cursor", "sessionEnd", 30_000, 600_000, 30_000],
  ] as const) {
    check(dialect, endEvent, installed.id, [endDefault, endDefault, endMax]);
    check(dialect, "PreToolUse", installed.id, [otherDefault, otherDefault, 600_000]);
  }
  check("claude", "SessionEnd", perHook.id, [3_000, 3_000, 4_200]);
  check("claude", "SessionEnd", perHook.id, [4_200, 3_000, 4_200], { timeoutSec: 12 });
  check("claude", "SessionEnd", plugin.id, [4_200, 4_200, 4_200]);
  check("claude", "SessionEnd", plugin.id, [2_000, 4_200, 4_200], { timeoutSec: 2 });
  check("grok", "SessionEnd", perHook.id, [3_000, 3_000, 60_000]);
  check("grok", "SessionEnd", perHook.id, [12_000, 3_000, 60_000], { timeoutSec: 12 });
  check("grok", "SessionEnd", plugin.id, [10_000, 10_000, 60_000]);
  check("grok", "SessionEnd", installed.id, [2_500, 2_500, 60_000], { extraEnv: { [GROK_TIMEOUT]: "8000" } });
  check("grok", "SessionEnd", installed.id, [25, 25, 60_000], { baseEnv: { ...env, [GROK_TIMEOUT]: "25" } });
  check("grok", "SessionEnd", installed.id, [60_000, 60_000, 60_000], { baseEnv: { ...env, [GROK_TIMEOUT]: "18446744073709551615" } });
  check("grok", "SessionEnd", installed.id, [1_500, 1_500, 60_000], { baseEnv: { ...env, [GROK_TIMEOUT]: "18446744073709551616" } });
});

// Intent: Claude Code's user settings env takes precedence over the launch environment, with the same budget in saved cases.
test("Claude user settings replace the launch budget and invalidate an older approval when the run time changes", async (t) => {
  const { engine, setBudget, installed, plugin } = sessionHooks(t);
  const budget = () => engine.previewHookTest(installed.id).timeoutMs;
  const settingsCases = [
    [undefined, 8_000], ["", 1_500], ["5s", 1_500], ["0", 1_500], ["-1", 1_500],
    [5000, 8_000], ["25", 25], ["90000", 90_000], ["700000", 600_000],
  ] as const;
  for (const [value, expected] of settingsCases) {
    setBudget(value);
    assert.equal(budget(), expected, `Claude setting ${JSON.stringify(value)}`);
  }
  setBudget("25");
  assert.equal(engine.previewHookTest(plugin.id, { timeoutMs: 1 }).timeoutMs, 25, "the test floor cannot outlast the session budget");

  setBudget("4200");
  engine.saveHookGuardrail(installed.id, { name: "Flush session", expect: "allow" });
  const testPreview = engine.previewHookTest(installed.id);
  const guardrailPreview = engine.previewHookGuardrails(installed.id);
  assert.equal(guardrailPreview.cases[0]?.preview.timeoutMs, testPreview.timeoutMs);
  setBudget("6000");
  const current = engine.previewHookGuardrails(installed.id);
  assert.equal(current.cases[0]?.preview.timeoutMs, 6_000);
  await assert.rejects(engine.runHookTest(installed.id, { previewHash: testPreview.previewHash }), /preview changed/i);
  await assert.rejects(engine.verifyHookGuardrails(installed.id, guardrailPreview.previewHash), /preview again/i);
});
