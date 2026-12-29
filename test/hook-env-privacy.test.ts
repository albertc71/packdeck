import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { commandHome } from "./command-home.ts";

const redacted = "[redacted: hook-config env]";
const token = "grok-hook-token-fixture-v1";
const mode = "audit-only";

function hookHome(t: TestContext) {
  const { home, write } = commandHome(t, "packdeck-hook-env-");
  const homes = homesFromEnv(process.env, home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], crewEnv: process.env, registerWithCli: false });
  return { home, write, engine };
}

function grokHook(t: TestContext) {
  const { home, write, engine } = hookHome(t);
  const script = path.join(home, "guard.cjs");
  const command = `"${process.execPath}" "${script}"`;
  const configure = (env: Record<string, string>) => write(".grok/config.toml", [
    "[[hooks.pre_tool_use]]",
    'matcher = "Bash"',
    "[[hooks.pre_tool_use.hooks]]",
    'type = "command"',
    `command = ${JSON.stringify(command)}`,
    "[hooks.pre_tool_use.hooks.env]",
    ...Object.entries(env).map(([name, value]) => `${name} = ${JSON.stringify(value)}`),
    "",
  ].join("\n"));
  const marker = path.join(home, "ran");
  write("guard.cjs", `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(marker)}, process.env.API_TOKEN === ${JSON.stringify(token)} &&
  process.env.HOOK_MODE === ${JSON.stringify(mode)} ? "exact environment" : "wrong environment");\n`);
  configure({ API_TOKEN: token, HOOK_MODE: mode });
  return { engine, command, configure, marker };
}

// Intent: configured sensitive values must stay out of hook lists and nested Test Run JSON.
test("bounded check: hook summary replies redact configured sensitive values", (t) => {
  const { engine, command, configure } = grokHook(t);
  const panel = createPanelRequests(engine);
  const [hook] = panel["packdeck.hooks.list"]({ harness: "grok" });
  assert.equal(hook?.command, command);
  engine.saveHookGuardrail(hook.id, { name: "Audit a shell command", expect: "allow" });
  for (const [name, value] of [
    ["API_TOKEN", token],
    ["deploy_dsn", "postgres://fixture.invalid/audit"],
    ["AWS_REGION", "us-east-2"],
  ]) {
    configure({ [name]: value, HOOK_MODE: mode });
    const list = panel["packdeck.hooks.list"]({ harness: "grok" });
    const all = engine.hooks();
    const direct = panel["packdeck.hook.preview"]({ id: hook.id });
    const saved = panel["packdeck.hook.guardrail.preview"]({ id: hook.id });
    for (const [label, reply, item] of [
      ["filtered list", list, list.find(({ id }) => id === hook.id)],
      ["all hooks", all, all.find(({ id }) => id === hook.id)],
      ["preview", direct, direct.hook],
      ["saved preview", saved, saved.cases[0]?.preview.hook],
    ] as const) {
      assert.equal(JSON.stringify(reply).includes(value), false, `${label} exposed ${name}`);
      assert.deepEqual(item?.env, { [name]: redacted, HOOK_MODE: mode }, `${label} environment`);
    }
  }
});

// Intent: lists returned by switches must mask values without altering the settings they restore.
test("switch replies mask a stashed hook's token and restoring keeps the original value", (t) => {
  const { home, write, engine } = hookHome(t);
  const panel = createPanelRequests(engine);
  const settings = ".claude/settings.json";
  const env = { API_TOKEN: "claude-hook-token-fixture", HOOK_MODE: mode };
  const expected = { API_TOKEN: redacted, HOOK_MODE: mode };
  write(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [
    { type: "command", command: "echo audit", env },
  ] }] } }));
  const [hook] = engine.hooks({ harness: "claude" });
  assert.equal(hook?.command, "echo audit");
  const { id } = hook;

  for (const [name, toggle] of [
    ["hook switch", (enabled: boolean) => panel["packdeck.hooks.toggle"]({ id, enabled })],
    ["refreshed list", (enabled: boolean) => panel["packdeck.hooks.toggleMany"]({ items: [{ id, enabled }] })],
    ["named switch list", (enabled: boolean) => engine.switchNamedHooks([id], enabled)],
  ] as const) {
    for (const enabled of [false, true]) {
      const reply = toggle(enabled);
      const item = "hook" in reply ? reply.hook : reply.hooks.find((hook) => hook.id === id);
      assert.equal(reply.changed, true, `${name} did not switch`);
      assert.equal(item?.states[0]?.status, enabled ? "on" : "stashed", name);
      assert.equal(JSON.stringify(reply).includes(env.API_TOKEN), false, `${name} exposed API_TOKEN`);
      assert.deepEqual(item?.env, expected, `${name} ${enabled ? "restored" : "stashed"} environment`);
      if (!enabled) {
        const preview = engine.previewHookTest(id);
        assert.equal(preview.hook.stashed, true);
        assert.equal(JSON.stringify(preview).includes(env.API_TOKEN), false, "stashed preview exposed API_TOKEN");
        assert.deepEqual(preview.hook.env, expected);
      } else {
        const restored = JSON.parse(fs.readFileSync(path.join(home, settings), "utf8"));
        assert.deepEqual(restored.hooks.PreToolUse[0].hooks[0].env, env, `${name} changed the restored environment`);
      }
    }
  }
});

// Intent: approving a Test Run for its exact preview must preserve the configured environment.
test("configured hook values reach the child only after approving the current preview", async (t) => {
  const { engine, command, configure, marker } = grokHook(t);
  const [hook] = engine.hooks({ harness: "grok" });
  assert.equal(hook?.command, command);
  const preview = engine.previewHookTest(hook.id);
  await assert.rejects(engine.runHookTest(hook.id), /never auto-run/);
  assert.equal(fs.existsSync(marker), false);
  const result = await engine.runHookTest(hook.id, { previewHash: preview.previewHash });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(fs.readFileSync(marker, "utf8"), "exact environment");

  fs.unlinkSync(marker);
  configure({ API_TOKEN: "grok-hook-token-fixture-v2", HOOK_MODE: mode });
  await assert.rejects(engine.runHookTest(hook.id, { previewHash: preview.previewHash }), /Hook preview changed/);
  assert.equal(fs.existsSync(marker), false);
});
