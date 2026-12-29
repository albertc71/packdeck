import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { type HookTestOptions } from "../src/hook-runner.ts";
import { readSessionEndTimeoutOverride, resolveTimeoutMs } from "../src/hook-timeouts.ts";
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
  return { engine, setBudget, env, homes, settings, installed, perHook, plugin };
}

// Intent: a harness’s user override affects only its own SessionEnd timeout, within the session and test limits.
test("bounded check: user overrides are scoped to their dialect and event and respect the effective cap", (t) => {
  const { homes, setBudget } = sessionHooks(t);
  const profiles = [
    { settings: undefined, claude: undefined, grok: undefined, claudeMs: undefined, grokMs: undefined },
    { settings: undefined, claude: "8000", grok: "2500", claudeMs: 8_000, grokMs: 2_500 },
    { settings: "2e3", claude: "8000", grok: "2e3", claudeMs: 2_000, grokMs: undefined },
    { settings: "64_000", claude: "8000", grok: "64_000", claudeMs: 64_000, grokMs: undefined },
    { settings: "", claude: "8000", grok: "0", claudeMs: undefined, grokMs: undefined },
    { settings: "5s", claude: "8000", grok: "-1", claudeMs: undefined, grokMs: undefined },
    { settings: 5000, claude: "8000", grok: "2500", claudeMs: 8_000, grokMs: 2_500 },
    { settings: "25", claude: undefined, grok: "25", claudeMs: 25, grokMs: 25 },
    { settings: "700000", claude: undefined, grok: "18446744073709551615", claudeMs: 700_000, grokMs: 70_000 },
    { settings: "1e20", claude: undefined, grok: "18446744073709551616", claudeMs: 1e20, grokMs: undefined },
  ];
  const dialects = [
    { dialect: "claude", endMax: 60_000, endDefault: 1_500, toolDefault: 600_000 },
    { dialect: "grok", endMax: 60_000, endDefault: 1_500, toolDefault: 5_000 },
    { dialect: "codex", endMax: 3_000, endDefault: 1_000, toolDefault: 600_000 },
    { dialect: "antigravity", endMax: 600_000, endDefault: 30_000, toolDefault: 30_000 },
    { dialect: "copilot", endMax: 600_000, endDefault: 30_000, toolDefault: 30_000 },
    { dialect: "cursor", endMax: 600_000, endDefault: 30_000, toolDefault: 30_000 },
  ] as const;
  for (const profile of profiles) {
    setBudget(profile.settings);
    const env = { [CLAUDE_TIMEOUT]: profile.claude, [GROK_TIMEOUT]: profile.grok };
    for (const { dialect, endMax, endDefault, toolDefault } of dialects) {
      for (const event of ["SessionEnd", "session_end", "PreToolUse"]) {
        const end = event !== "PreToolUse";
        const override = !end ? undefined : dialect === "claude" ? profile.claudeMs : dialect === "grok" ? profile.grokMs : undefined;
        const read = readSessionEndTimeoutOverride(homes, dialect, event, env);
        if (override === profile.grokMs && profile.grok === "18446744073709551615" && end && dialect === "grok") {
          assert.ok(read.ms !== undefined && read.ms > endMax);
        } else {
          assert.equal(read.ms, override, `${dialect} ${event} ${JSON.stringify(env)}`);
        }
        for (const sourceKind of ["installed", "library"] as const) {
          const nativeCap = !end ? 600_000 : dialect !== "claude" ? endMax
            : override ?? (sourceKind === "library" ? 1_500 : endMax);
          const expectedCap = Math.min(600_000, nativeCap);
          for (const hookTimeout of [undefined, 3, 75]) {
            for (const testTimeout of [undefined, 0.001, 20, 700]) {
              const explicit = testTimeout ?? hookTimeout;
              const requested = explicit === undefined ? (override ?? (end ? endDefault : toolDefault)) : explicit * 1000;
              const expected = Math.min(expectedCap, explicit === undefined ? requested : Math.max(100, requested));
              const opts = { dialect, event, sourceKind, userSessionEndTimeoutMs: read.ms, timeoutSec: testTimeout };
              const got = resolveTimeoutMs(hookTimeout, opts);
              const label = JSON.stringify({ ...opts, hookTimeout, settings: profile.settings });
              assert.equal(got.maxMs, expectedCap, label);
              assert.equal(got.timeoutMs, expected, label);
              assert.equal(Boolean(got.warning), expected !== requested, label);
              if (requested > expectedCap) assert.match(got.warning!, /exceeds .*maximum.*clamped to /, label);
            }
          }
        }
      }
    }
  }
});

// Intent: if a file that may set the budget cannot be read, name it without disclosing its contents.
test("a malformed or unreadable Claude user settings file is named in the preview", (t) => {
  const { engine, settings, plugin } = sessionHooks(t);
  const options: HookTestOptions = { dialect: "claude", timeoutSec: 2 };
  const preview = () => engine.previewHookTest(plugin.id, options);
  const absent = () => fs.rmSync(settings, { force: true, recursive: true });
  absent();
  const missing = preview();
  assert.equal(missing.timeoutMaxMs, 8_000);
  assert.ok(!missing.warnings.some((warning) => warning.includes("settings.json")));
  for (const contents of [
    '{"env": {"ANTHROPIC_AUTH_TOKEN": "credential-shaped-fixture",',
    `{"env": {"${CLAUDE_TIMEOUT}": "2000",}}`,
    `{ /* work settings */ "env": {"${CLAUDE_TIMEOUT}": "2000"}}`,
  ]) {
    fs.writeFileSync(settings, contents);
    const invalid = preview();
    assert.equal(invalid.timeoutMaxMs, 8_000, "invalid JSON must fall back to the launch value");
    assert.ok(invalid.warnings.some((warning) => warning.includes("settings.json") && warning.includes("invalid JSON")));
    assert.ok(!invalid.warnings.join("\n").includes("credential-shaped-fixture"));
  }
  absent();
  fs.mkdirSync(settings);
  assert.ok(preview().warnings.some((warning) => warning.includes("settings.json") && warning.includes("not a regular file")));
});

// Intent: changing only the effective execution timeout must stale both a run and a saved case preview.
test("bounded check: preview approvals follow the effective timeout rather than the raw override", async (t) => {
  const { engine, setBudget, env, installed, perHook, plugin } = sessionHooks(t);
  const states = [
    { file: undefined, launch: "8000", grok: "2500", effective: [8_000, 3_000, 8_000, 2_500] },
    { file: "", launch: "8000", grok: "3500", effective: [1_500, 3_000, 1_500, 3_500] },
    { file: "2000", launch: "8000", grok: "3500", effective: [2_000, 2_000, 2_000, 3_500] },
    { file: "2e3", launch: "7000", grok: "0", effective: [2_000, 2_000, 2_000, 1_500] },
  ];
  const apply = (state: typeof states[number]) => {
    setBudget(state.file);
    env[CLAUDE_TIMEOUT] = state.launch;
    env[GROK_TIMEOUT] = state.grok;
  };
  const scopes = [
    [installed, "claude"], [perHook, "claude"], [plugin, "claude"], [installed, "grok"],
  ] as const;
  for (const [i, [hook, dialect]] of scopes.entries()) {
    const options = { dialect, event: "SessionEnd" } as const;
    engine.saveHookGuardrail(hook.id, { ...options, name: `${dialect} session cleanup`, expect: "allow" });
    for (const before of states) {
      apply(before);
      const testPreview = engine.previewHookTest(hook.id, options);
      const guardrailPreview = engine.previewHookGuardrails(hook.id);
      const guardId = guardrailPreview.cases.find(({ fixture }) => fixture.dialect === dialect)?.fixture.id;
      assert.ok(guardId);
      assert.equal(testPreview.timeoutMs, before.effective[i]);
      for (const after of states) {
        apply(after);
        const current = engine.previewHookTest(hook.id, options);
        const currentGuardrails = engine.previewHookGuardrails(hook.id);
        assert.equal(current.timeoutMs, after.effective[i]);
        assert.equal(currentGuardrails.cases.find(({ fixture }) => fixture.id === guardId)?.preview.timeoutMs, after.effective[i]);
        if (before.effective[i] === after.effective[i]) {
          assert.equal(current.previewHash, testPreview.previewHash);
        } else {
          await assert.rejects(engine.runHookTest(hook.id, { ...options, previewHash: testPreview.previewHash }), /preview changed/i);
          await assert.rejects(engine.verifyHookGuardrails(hook.id, guardrailPreview.previewHash), /preview again/i);
        }
      }
    }
  }
});
