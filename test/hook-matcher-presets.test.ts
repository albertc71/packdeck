// Intent: Test Run and packdeck hooks test fill in an example input the tested hook's own matcher selects:
// start source, compaction trigger, end reason, subagent type, and tool names including regex-anchored forms
// such as ^apply_patch$. Unsupported or unknown matchers keep editable defaults, and explicit stdin overrides win.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { buildHookStdinPreset, type HookDialect } from "../src/hook-runner.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { fileOnlyEnv, stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

function installHooks(
  t: TestContext,
  dialect: "claude" | "codex",
  entries: Array<{ event: string; matcher?: string }>,
) {
  const root = scratchFolder(t, `packdeck-matcher-${dialect}-`);
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  const dir = dialect === "codex" ? homes.codex : homes.claude;
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(homes.grokSystem, { recursive: true });

  // Echoes stdin to its output file and exits nonzero when a required field does not match the expected value.
  const script = path.join(root, "check-field.mjs");
  fs.writeFileSync(
    script,
    [
      'import fs from "node:fs";',
      "const [outFile, field, expected] = process.argv.slice(2);",
      'const raw = fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(outFile, raw, "utf8");',
      "const input = JSON.parse(raw);",
      'if (field && input[field] !== expected) {',
      '  process.stderr.write(`expected ${field}=${expected}, got ${input[field]}\\n`);',
      "  process.exit(2);",
      "}",
    ].join("\n") + "\n",
  );

  const settings: Record<string, unknown[]> = {};
  const outFiles: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const outFile = path.join(root, `received-${index}.json`);
    outFiles.push(outFile);
    (settings[entry.event] ??= []).push({
      ...(entry.matcher === undefined ? {} : { matcher: entry.matcher }),
      hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(outFile)}` }],
    });
  }
  const configName = dialect === "codex" ? "hooks.json" : "settings.json";
  fs.writeFileSync(path.join(dir, configName), JSON.stringify({ hooks: settings }, null, 2));

  const engine = openEngine({
    home: homes.packdeck,
    homes,
    crewEnv: { ...stripAgentEnv(), HOME: root, USERPROFILE: root },
    allowRoots: entityAllowRoots(homes),
    registerWithCli: false,
  });
  const hooks = engine.hooks({ harness: dialect });
  const ids = entries.map((_, index) => hooks.find((hook) => hook.command?.includes(`received-${index}.json`))!.id);
  return { root, homes, engine, script, outFiles, ids };
}

test("buildHookStdinPreset picks lifecycle and tool values named by plain, grouped, anchored, and mixed matchers", () => {
  const cwd = "/tmp/packdeck-matcher-workspace";
  const cases: Array<{
    dialect: HookDialect;
    event: string;
    matcher: string;
    field: string;
    expected: unknown;
    extra?: (payload: Record<string, unknown>) => void;
  }> = [
    // SessionStart source
    { dialect: "claude", event: "SessionStart", matcher: "resume", field: "source", expected: "resume" },
    { dialect: "codex", event: "SessionStart", matcher: "resume", field: "source", expected: "resume" },
    { dialect: "codex", event: "SessionStart", matcher: "^clear$", field: "source", expected: "clear" },
    { dialect: "claude", event: "SessionStart", matcher: "^(?:compact|fork)$", field: "source", expected: "compact" },
    { dialect: "claude", event: "SessionStart", matcher: "unknown|fork", field: "source", expected: "fork" },
    { dialect: "claude", event: "SessionStart", matcher: "resume, clear", field: "source", expected: "resume" },
    { dialect: "codex", event: "SessionStart", matcher: "resume, clear", field: "source", expected: "startup" },
    { dialect: "grok", event: "SessionStart", matcher: "foo.*|resume", field: "source", expected: "resume" },
    { dialect: "claude", event: "SessionStart", matcher: "unknown_only", field: "source", expected: "startup" },
    { dialect: "codex", event: "SessionStart", matcher: "*", field: "source", expected: "startup" },
    { dialect: "copilot", event: "sessionStart", matcher: "resume", field: "source", expected: "new" },

    // PreCompact / PostCompact trigger
    { dialect: "claude", event: "PreCompact", matcher: "auto", field: "trigger", expected: "auto" },
    { dialect: "codex", event: "PreCompact", matcher: "auto", field: "trigger", expected: "auto" },
    { dialect: "codex", event: "PostCompact", matcher: "^auto$", field: "trigger", expected: "auto" },
    { dialect: "claude", event: "PostCompact", matcher: "manual|auto", field: "trigger", expected: "manual" },
    { dialect: "claude", event: "PostCompact", matcher: "auto|manual", field: "trigger", expected: "auto" },
    { dialect: "codex", event: "PreCompact", matcher: "(?:bogus|auto)", field: "trigger", expected: "auto" },
    { dialect: "codex", event: "PreCompact", matcher: "bogus", field: "trigger", expected: "manual" },
    { dialect: "copilot", event: "preCompact", matcher: "^auto$", field: "trigger", expected: "auto" },
    { dialect: "copilot", event: "PreCompact", matcher: "foo|auto", field: "trigger", expected: "auto" },

    // SessionEnd reason
    { dialect: "claude", event: "SessionEnd", matcher: "logout", field: "reason", expected: "logout" },
    { dialect: "claude", event: "SessionEnd", matcher: "^(clear|resume)$", field: "reason", expected: "clear" },
    { dialect: "claude", event: "SessionEnd", matcher: "prompt_input_exit", field: "reason", expected: "prompt_input_exit" },
    { dialect: "claude", event: "SessionEnd", matcher: "bypass_permissions_disabled", field: "reason", expected: "other" },
    { dialect: "grok", event: "SessionEnd", matcher: "clear", field: "reason", expected: "clear" },
    { dialect: "codex", event: "SessionEnd", matcher: "clear", field: "reason", expected: "other" },
    { dialect: "codex", event: "SessionEnd", matcher: "other", field: "reason", expected: "other" },

    // SubagentStart / SubagentStop agent_type / agentName
    { dialect: "claude", event: "SubagentStart", matcher: "Explore", field: "agent_type", expected: "Explore" },
    { dialect: "claude", event: "SubagentStart", matcher: "^my-plugin:reviewer$", field: "agent_type", expected: "my-plugin:reviewer" },
    { dialect: "claude", event: "SubagentStop", matcher: "^Plan$", field: "agent_type", expected: "Plan" },
    { dialect: "grok", event: "SubagentStart", matcher: "researcher|worker", field: "agent_type", expected: "researcher" },
    { dialect: "grok", event: "SubagentStop", matcher: "^researcher$", field: "agent_type", expected: "researcher" },
    { dialect: "codex", event: "SubagentStart", matcher: "^explorer$", field: "agent_type", expected: "explorer" },
    { dialect: "codex", event: "SubagentStop", matcher: "reviewer|worker", field: "agent_type", expected: "reviewer" },
    { dialect: "codex", event: "SubagentStart", matcher: "", field: "agent_type", expected: "worker" },
    { dialect: "claude", event: "SubagentStart", matcher: ".*", field: "agent_type", expected: "general-purpose" },
    { dialect: "copilot", event: "subagentStart", matcher: "^security-review$", field: "agentName", expected: "security-review" },
    { dialect: "copilot", event: "notification", matcher: "foo|permission_prompt", field: "notification_type", expected: "permission_prompt" },

    // Tool matchers across dialects
    {
      dialect: "codex",
      event: "PreToolUse",
      matcher: "^apply_patch$",
      field: "tool_name",
      expected: "apply_patch",
      extra: (p) => assert.deepEqual(Object.keys(p.tool_input as Record<string, unknown>), ["command"]),
    },
    {
      dialect: "codex",
      event: "PreToolUse",
      matcher: "^Edit$",
      field: "tool_name",
      expected: "apply_patch",
      extra: (p) => assert.deepEqual(Object.keys(p.tool_input as Record<string, unknown>), ["command"]),
    },
    {
      dialect: "codex",
      event: "PostToolUse",
      matcher: "^(?:Write|Bash)$",
      field: "tool_name",
      expected: "apply_patch",
      extra: (p) => assert.equal(typeof p.tool_response, "string"),
    },
    {
      dialect: "codex",
      event: "PermissionRequest",
      matcher: "^apply_patch$|^Bash$",
      field: "tool_name",
      expected: "apply_patch",
      extra: (p) => assert.deepEqual(Object.keys(p.tool_input as Record<string, unknown>), ["command"]),
    },
    { dialect: "codex", event: "PreToolUse", matcher: "^Agent$", field: "tool_name", expected: "spawn_agent" },
    { dialect: "codex", event: "PostToolUse", matcher: "Agent", field: "tool_name", expected: "spawn_agent" },
    {
      dialect: "codex",
      event: "PreToolUse",
      matcher: "^mcp__filesystem__read_file$",
      field: "tool_name",
      expected: "mcp__filesystem__read_file",
    },
    { dialect: "codex", event: "PreToolUse", matcher: "mcp__filesystem__.*", field: "tool_name", expected: "Bash" },
    { dialect: "claude", event: "PreToolUse", matcher: "^Edit$", field: "tool_name", expected: "Edit" },
    { dialect: "claude", event: "PreToolUse", matcher: "Edit, Write", field: "tool_name", expected: "Edit" },
    { dialect: "codex", event: "PreToolUse", matcher: "Edit, Write", field: "tool_name", expected: "Bash" },
    { dialect: "claude", event: "PreToolUse", matcher: "server\\.tool", field: "tool_name", expected: "server.tool" },
    { dialect: "claude", event: "PreToolUse", matcher: "server.tool", field: "tool_name", expected: "Bash" },
    { dialect: "codex", event: "PreToolUse", matcher: "^apply_(?:patch|edit)$", field: "tool_name", expected: "apply_patch" },
    { dialect: "codex", event: "PreToolUse", matcher: "(^apply_patch$)|(^Bash$)", field: "tool_name", expected: "apply_patch" },
    { dialect: "cursor", event: "postToolUse", matcher: "^MCP:search$", field: "tool_name", expected: "MCP:search" },
    { dialect: "antigravity", event: "PreToolUse", matcher: "^Edit$", field: "toolCall", expected: undefined, extra: (p) => {
      assert.equal((p.toolCall as { name: string }).name, "edit_file");
    } },
    { dialect: "copilot", event: "preToolUse", matcher: "^Edit$", field: "toolName", expected: "edit" },
    { dialect: "copilot", event: "PreToolUse", matcher: "^apply_patch$", field: "tool_name", expected: "Edit" },
    // Prototype-property literals remain plain data strings.
    { dialect: "claude", event: "PreToolUse", matcher: "^constructor$", field: "tool_name", expected: "constructor" },
    { dialect: "claude", event: "SubagentStart", matcher: "^toString$", field: "agent_type", expected: "toString" },
  ];

  for (const c of cases) {
    const preset = buildHookStdinPreset(c.dialect, c.event, cwd, c.matcher);
    const label = `${c.dialect} ${c.event} matcher=${JSON.stringify(c.matcher)}`;
    if (c.expected !== undefined) {
      assert.equal(preset.payload[c.field], c.expected, label);
    }
    c.extra?.(preset.payload);
  }
});

test("unsupported, invalid, or pathological regex matchers safely fall back to editable defaults", () => {
  const cwd = "/tmp/packdeck-matcher-workspace";
  const unsupported = [
    "",
    "   ",
    "*",
    ".*",
    "^.*$",
    "^.+$",
    "**",
    "^(?!resume)startup",
    "^(?!resume).*$",
    "^(?:resume)?$",
    "^resume+$",
    "^resume{1,2}$",
    "^[a-z]+$",
    "^(resume|clear",
    "resume)clear",
    "a^b",
    "a$b",
    "^(a$)b$",
    "^(a|b$)c$",
    "x(^a$)",
    "(?i)resume",
    "\\d+",
    "resume\\",
    "foo bar",
    "((((((((((resume))))))))))",
    "a".repeat(600),
    "^()$",
    "resume",
  ];
  for (const matcher of unsupported) {
    const expectedSource = matcher === "resume" ? "resume" : "startup";
    const expectedTool = matcher === "resume" ? "resume" : "Bash";
    assert.equal(
      buildHookStdinPreset("claude", "SessionStart", cwd, matcher).payload.source,
      expectedSource,
      `SessionStart matcher=${JSON.stringify(matcher)}`,
    );
    assert.equal(
      buildHookStdinPreset("codex", "PreToolUse", cwd, matcher).payload.tool_name,
      expectedTool,
      `PreToolUse matcher=${JSON.stringify(matcher)}`,
    );
  }
  // Bounded expansion handles repeated alternations cleanly without backtracking or blowing up memory.
  const repeated = "(a|b)".repeat(10);
  assert.equal(buildHookStdinPreset("claude", "SessionStart", cwd, repeated).payload.source, "startup");
  assert.equal(buildHookStdinPreset("codex", "PreToolUse", cwd, repeated).payload.tool_name, "aaaaaaaaaa");
  // An unsupported branch before a literal branch still yields the literal alternative,
  // while a lookahead containing a valid word must not expose that word.
  assert.equal(
    buildHookStdinPreset("codex", "PreCompact", cwd, "foo(?i)bar|auto").payload.trigger,
    "auto",
  );
  assert.equal(
    buildHookStdinPreset("codex", "SessionStart", cwd, "^(?:(?!resume)startup|clear)$").payload.source,
    "clear",
  );
});

test("packdeck hooks test previews and runs matcher-selected inputs and preserves explicit stdin overrides", (t) => {
  const entries = [
    { event: "SessionStart", matcher: "resume" },
    { event: "PreCompact", matcher: "auto" },
    { event: "SessionEnd", matcher: "logout" },
    { event: "SubagentStart", matcher: "^my-plugin:reviewer$" },
    { event: "PreToolUse", matcher: "^apply_patch$" },
    { event: "PreToolUse", matcher: "mcp__filesystem__.*" },
  ];
  const { root, homes, outFiles } = installHooks(t, "claude", entries);
  const env = { ...fileOnlyEnv(root), PACKDECK_GROK_SYSTEM_DIR: homes.grokSystem };
  const cli = (...args: string[]) => {
    const res = spawnSync(process.execPath, [path.resolve("src/bin.js"), "hooks", ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout;
  };

  const listed: Array<{ id: string; rawEvent?: string; matcher: string }> = JSON.parse(cli("list", "--harness", "claude", "--json"));
  const expectations: Array<{ event: string; matcher: string; field: string; expected: string }> = [
    { event: "SessionStart", matcher: "resume", field: "source", expected: "resume" },
    { event: "PreCompact", matcher: "auto", field: "trigger", expected: "auto" },
    { event: "SessionEnd", matcher: "logout", field: "reason", expected: "logout" },
    { event: "SubagentStart", matcher: "^my-plugin:reviewer$", field: "agent_type", expected: "my-plugin:reviewer" },
    { event: "PreToolUse", matcher: "^apply_patch$", field: "tool_name", expected: "apply_patch" },
    { event: "PreToolUse", matcher: "mcp__filesystem__.*", field: "tool_name", expected: "Bash" },
  ];

  for (const [index, exp] of expectations.entries()) {
    const hook = listed.find((item) => item.rawEvent === exp.event && item.matcher === exp.matcher)!;
    assert.ok(hook, `missing hook ${exp.event} ${exp.matcher}`);
    const preview = JSON.parse(cli("test", hook.id, "--json"));
    const previewPayload = JSON.parse(preview.stdinJson) as Record<string, unknown>;
    assert.equal(previewPayload[exp.field], exp.expected, `preview ${exp.event} ${exp.matcher}`);

    const result = JSON.parse(cli("test", hook.id, "--run", "--preview-hash", preview.previewHash, "--json"));
    assert.equal(result.exitCode, 0, `run ${exp.event} ${exp.matcher}`);
    const received = JSON.parse(fs.readFileSync(outFiles[index], "utf8")) as Record<string, unknown>;
    assert.equal(received[exp.field], exp.expected, `received ${exp.event} ${exp.matcher}`);
  }

  // Explicit --stdin override stays authoritative over the matcher-selected preset.
  const resumeHook = listed.find((item) => item.rawEvent === "SessionStart" && item.matcher === "resume")!;
  const override = JSON.stringify({ hook_event_name: "SessionStart", source: "fork" });
  const overridePreview = JSON.parse(cli("test", resumeHook.id, "--stdin", override, "--json"));
  assert.equal(JSON.parse(overridePreview.stdinJson).source, "fork");
  cli("test", resumeHook.id, "--stdin", override, "--run", "--preview-hash", overridePreview.previewHash, "--json");
  assert.equal(JSON.parse(fs.readFileSync(outFiles[0], "utf8")).source, "fork");
});

test("Codex engine preview and run deliver matcher-selected fields with Codex's documented schema", async (t) => {
  const { engine, ids, outFiles } = installHooks(t, "codex", [
    { event: "SessionStart", matcher: "unknown|resume" },
    { event: "PreCompact", matcher: "^auto$" },
    { event: "SessionEnd", matcher: "clear" },
    { event: "SubagentStart", matcher: "^explorer$" },
    { event: "PreToolUse", matcher: "^apply_patch$" },
    { event: "PreToolUse", matcher: "^Edit$" },
    { event: "PreToolUse", matcher: "^Agent$" },
  ]);
  const expected: Array<[string, string]> = [
    ["source", "resume"],
    ["trigger", "auto"],
    ["reason", "other"],
    ["agent_type", "explorer"],
    ["tool_name", "apply_patch"],
    ["tool_name", "apply_patch"],
    ["tool_name", "spawn_agent"],
  ];
  await Promise.all(expected.map(async ([field, value], index) => {
    const preview = engine.previewHookTest(ids[index]);
    assert.equal(JSON.parse(preview.stdinJson)[field], value, `preview index ${index}`);
    const res = await engine.runHookTest(ids[index], { confirmed: true, previewHash: preview.previewHash });
    assert.equal(res.exitCode, 0, `run index ${index}`);
    const received = JSON.parse(fs.readFileSync(outFiles[index], "utf8")) as Record<string, unknown>;
    assert.equal(received[field], value, `received index ${index}`);
  }));
});
