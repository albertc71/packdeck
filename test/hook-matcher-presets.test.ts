// Intent: Test Run and packdeck hooks test fill in an example input the tested hook's own matcher selects
// across each agent's actual match field, keeping editable defaults for unsupported or unknown patterns
// and keeping explicit stdin overrides authoritative.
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
  entries: ReadonlyArray<{ event: string; matcher?: string }>,
) {
  const root = scratchFolder(t, `packdeck-matcher-${dialect}-`);
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  const dir = dialect === "codex" ? homes.codex : homes.claude;
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(homes.grokSystem, { recursive: true });

  const script = path.join(root, "record-stdin.mjs");
  fs.writeFileSync(script, 'import fs from "node:fs";\nfs.writeFileSync(process.argv[2], fs.readFileSync(0));\n');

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
  return { root, homes, engine, outFiles, ids };
}

function readMatchField(dialect: HookDialect, event: string, payload: Record<string, unknown>): unknown {
  if (dialect === "antigravity") return (payload.toolCall as { name?: unknown } | undefined)?.name;
  if (dialect === "cursor") {
    return event === "subagentStart" || event === "subagentStop" ? payload.subagent_type : payload.tool_name;
  }
  if (dialect === "copilot") {
    if (event === "preCompact" || event === "PreCompact") return payload.trigger;
    if (event === "notification") return payload.notification_type;
    if (event === "subagentStart") return payload.agentName;
    return /^[A-Z]/.test(event) ? payload.tool_name : payload.toolName;
  }
  if (event === "SessionStart") return payload.source;
  if (event === "SessionEnd") return payload.reason;
  if (event === "PreCompact" || event === "PostCompact") return dialect === "grok" ? payload.source : payload.trigger;
  if (event === "SubagentStart" || event === "SubagentStop" || event === "SubagentEnd") {
    return dialect === "grok" ? payload.subagentType : payload.agent_type;
  }
  return payload.tool_name;
}

// Independent oracle of matcher aliases: maps an emitted tool name to every literal matcher token the agent accepts for it.
function acceptedByMatcher(dialect: HookDialect, emitted: string, matcher: string): boolean {
  const re = new RegExp(`^(?:${matcher})$`);
  if (re.test(emitted)) return true;
  if (dialect === "codex" && emitted === "apply_patch") return re.test("Edit") || re.test("Write");
  if (dialect === "codex" && emitted === "spawn_agent") return re.test("Agent");
  return false;
}

// Rule: across documented lifecycle values, subagent types, tool names, event spellings, and literal/anchored/grouped
// alternatives (including mixed with unknown or unsupported branches), buildHookStdinPreset emits the event's actual
// match field with a value selected by the hook's matcher.
test("bounded check: supported matchers with a valid named alternative emit a value selected by the matcher", (t) => {
  const cwd = "/tmp/packdeck-matcher-workspace";
  const matcherForms = (value: string, other = "other_unused") => [
    value,
    `^${value}$`,
    `^(?:${value})$`,
    `unknown|${value}`,
    `^(?:unknown|${value})$`,
    `^(${value}|${other}$)`,
    `^(?:${value}|${other}$)$`,
    `foo.*|${value}`,
  ];
  const spell = (dialect: HookDialect, event: string): string[] => {
    // Copilot chooses camelCase vs PascalCase from the configured casing, so lowercase spellings belong to camelCase rows.
    if (dialect === "copilot" && /^[A-Z]/.test(event)) return [event];
    const words = event.split(/(?=[A-Z])/).map((w) => w.toLowerCase());
    return [event, words.join("_"), words.join("-")];
  };

  type MatrixRow = { dialect: HookDialect; events: string[]; values: string[]; other?: string; grokAlsoToolName?: boolean };
  const rows: MatrixRow[] = [
    { dialect: "claude", events: ["SessionStart"], values: ["startup", "resume", "clear", "compact", "fork"] },
    { dialect: "codex", events: ["SessionStart"], values: ["startup", "resume", "clear", "compact", "fork"] },
    { dialect: "grok", events: ["SessionStart"], values: ["startup", "resume", "clear", "compact", "fork"] },
    { dialect: "claude", events: ["PreCompact", "PostCompact"], values: ["manual", "auto"] },
    { dialect: "codex", events: ["PreCompact", "PostCompact"], values: ["manual", "auto"] },
    { dialect: "grok", events: ["PreCompact", "PostCompact"], values: ["manual", "auto"] },
    { dialect: "copilot", events: ["preCompact", "PreCompact"], values: ["manual", "auto"] },
    { dialect: "claude", events: ["SessionEnd"], values: ["clear", "resume", "logout", "prompt_input_exit", "other"] },
    { dialect: "codex", events: ["SessionEnd"], values: ["other"] },
    { dialect: "grok", events: ["SessionEnd"], values: ["shutdown", "channel_closed"] },
    { dialect: "claude", events: ["SubagentStart", "SubagentStop"], values: ["Explore", "Plan", "my-plugin:reviewer"] },
    { dialect: "codex", events: ["SubagentStart", "SubagentStop"], values: ["explorer", "worker", "my-plugin:reviewer"] },
    { dialect: "grok", events: ["SubagentStart", "SubagentStop", "SubagentEnd"], values: ["researcher", "worker"] },
    { dialect: "cursor", events: ["subagentStart", "subagentStop"], values: ["explore", "generalPurpose"] },
    { dialect: "copilot", events: ["subagentStart"], values: ["explore", "security-review"] },
    { dialect: "copilot", events: ["notification"], values: ["permission_prompt", "agent_idle", "shell_completed"] },
    { dialect: "claude", events: ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"], values: ["Bash", "Edit", "mcp__fs__read"] },
    { dialect: "codex", events: ["PreToolUse", "PostToolUse", "PermissionRequest"], values: ["Bash", "apply_patch", "Edit", "Write", "Agent", "mcp__fs__read"] },
    { dialect: "grok", events: ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied"], values: ["Bash", "Edit", "mcp__fs__read"], grokAlsoToolName: true },
    { dialect: "cursor", events: ["preToolUse", "postToolUse", "postToolUseFailure"], values: ["Shell", "Read", "MCP:search"] },
    { dialect: "antigravity", events: ["PreToolUse", "PostToolUse"], values: ["run_command", "read_file", "edit_file"] },
    { dialect: "copilot", events: ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"], values: ["Bash", "Read", "Agent"] },
    { dialect: "copilot", events: ["preToolUse", "postToolUse", "postToolUseFailure", "permissionRequest"], values: ["bash", "view", "apply_patch"] },
  ];

  let checked = 0;
  for (const row of rows) {
    for (const rawEvent of row.events) {
      for (const spelling of spell(row.dialect, rawEvent)) {
        for (const value of row.values) {
          for (const matcher of matcherForms(value, row.other)) {
            const preset = buildHookStdinPreset(row.dialect, spelling, cwd, matcher);
            const label = `${row.dialect} ${spelling} matcher=${JSON.stringify(matcher)}`;
            assert.equal(preset.event, rawEvent, label);
            const emitted = readMatchField(row.dialect, preset.event, preset.payload);
            assert.equal(typeof emitted, "string", `${label}: emitted match field missing`);
            assert.equal(acceptedByMatcher(row.dialect, emitted as string, matcher), true, `${label}: emitted=${JSON.stringify(emitted)}`);
            if (row.grokAlsoToolName) {
              assert.equal(preset.payload.toolName, emitted, `${label}: Grok camelCase toolName`);
            }
            if (row.dialect === "grok" && (rawEvent === "SubagentStop" || rawEvent === "SubagentEnd")) {
              assert.equal(preset.payload.phase, "gate", `${label}: Grok stop phase`);
              assert.equal(preset.payload.hook_event_name, "SubagentStop", `${label}: Grok wire event`);
            }
            checked += 1;
          }
        }
      }
    }
  }

  // Translated-tool alternatives select the candidate already in the event's native vocabulary.
  const nativePreference: Array<[HookDialect, string, string, string]> = [
    ["copilot", "PreToolUse", "^(apply_patch|Read)$", "Read"],
    ["copilot", "PermissionRequest", "^(apply_patch|Read)$", "Read"],
    ["copilot", "PreToolUse", "^(Task|Read)$", "Read"],
    ["copilot", "PermissionRequest", "^(Task|Read)$", "Read"],
    ["copilot", "preToolUse", "^(Edit|view)$", "view"],
    ["copilot", "permissionRequest", "^(Edit|view)$", "view"],
    ["cursor", "preToolUse", "^(Edit|Read)$", "Read"],
    ["cursor", "postToolUse", "^(Edit|Read)$", "Read"],
    ["cursor", "postToolUseFailure", "^(Edit|Read)$", "Read"],
    ["antigravity", "PreToolUse", "^(Edit|read_file)$", "read_file"],
    ["antigravity", "PostToolUse", "^(Edit|read_file)$", "read_file"],
    ["codex", "PreToolUse", "^(Edit|Write)$", "apply_patch"],
    ["codex", "PreToolUse", "^(Agent|Bash)$", "spawn_agent"],
  ];
  for (const [dialect, event, matcher, expected] of nativePreference) {
    const preset = buildHookStdinPreset(dialect, event, cwd, matcher);
    const emitted = readMatchField(dialect, preset.event, preset.payload);
    assert.equal(emitted, expected, `${dialect} ${event} ${matcher}`);
    assert.equal(acceptedByMatcher(dialect, emitted as string, matcher), true, `${dialect} ${event} ${matcher}`);
    checked += 1;
  }

  t.diagnostic(`${checked} cases`);
});

test("dialect-specific edge cases, exact lists, anchors, dotted names, and unsupported pattern fallbacks", () => {
  const cwd = "/tmp/packdeck-matcher-workspace";

  // Claude comma lists work on Claude only; Codex treats "," as regex syntax.
  assert.equal(buildHookStdinPreset("claude", "SessionStart", cwd, "resume, clear").payload.source, "resume");
  assert.equal(buildHookStdinPreset("claude", "PreToolUse", cwd, "Edit, Write").payload.tool_name, "Edit");
  assert.equal(buildHookStdinPreset("codex", "SessionStart", cwd, "resume, clear").payload.source, "startup");
  assert.equal(buildHookStdinPreset("codex", "PreToolUse", cwd, "Edit, Write").payload.tool_name, "Bash");

  // Long plain lists are not truncated before finding a valid value (both Claude exact list and Codex regex alternation).
  const longList = `${Array.from({ length: 64 }, (_, i) => `x${i}`).join("|")}|resume`;
  assert.equal(buildHookStdinPreset("claude", "SessionStart", cwd, longList).payload.source, "resume");
  assert.equal(buildHookStdinPreset("codex", "SessionStart", cwd, longList).payload.source, "resume");

  // End anchors stay local to their own branch.
  assert.equal(buildHookStdinPreset("claude", "SessionStart", cwd, "^(resume|clear$)$").payload.source, "resume");
  assert.equal(buildHookStdinPreset("codex", "PreToolUse", cwd, "^(apply_patch|Edit$)$").payload.tool_name, "apply_patch");
  assert.equal(buildHookStdinPreset("codex", "PreToolUse", cwd, "^(a|b$)c$").payload.tool_name, "ac");
  assert.equal(buildHookStdinPreset("codex", "PreToolUse", cwd, "^(a$)b$").payload.tool_name, "Bash");

  // Bare dotted names remain supported while quantified .* falls back to the default.
  assert.equal(buildHookStdinPreset("claude", "PreToolUse", cwd, "server.tool").payload.tool_name, "server.tool");
  assert.equal(buildHookStdinPreset("claude", "PreToolUse", cwd, "server\\.tool").payload.tool_name, "server.tool");
  assert.equal(buildHookStdinPreset("codex", "PreToolUse", cwd, "mcp__filesystem__.*").payload.tool_name, "Bash");

  // Documented closed enums keep their defaults when only unknown/removed values appear.
  assert.equal(buildHookStdinPreset("claude", "SessionStart", cwd, "unknown_only").payload.source, "startup");
  assert.equal(buildHookStdinPreset("claude", "SessionEnd", cwd, "bypass_permissions_disabled").payload.reason, "other");
  assert.equal(buildHookStdinPreset("codex", "SessionEnd", cwd, "clear").payload.reason, "other");
  assert.equal(buildHookStdinPreset("grok", "SessionEnd", cwd, "clear").payload.reason, "shutdown");
  assert.equal(buildHookStdinPreset("copilot", "sessionStart", cwd, "resume").payload.source, "new");

  // Grok native payload fields match what Grok's own matcher tests.
  const grokCompact = buildHookStdinPreset("grok", "PreCompact", cwd, "^auto$").payload;
  assert.equal(grokCompact.source, "auto");
  assert.equal("trigger" in grokCompact, false);
  const grokSubagentEnd = buildHookStdinPreset("grok", "SubagentEnd", cwd, "^worker$").payload;
  assert.equal(grokSubagentEnd.subagentType, "worker");
  assert.equal(grokSubagentEnd.phase, "gate");
  assert.equal(grokSubagentEnd.hook_event_name, "SubagentStop");
  assert.equal("tool_name" in grokSubagentEnd, false);

  // Plain Copilot Task still translates to Agent on PascalCase events when no candidate matches verbatim.
  assert.equal(buildHookStdinPreset("copilot", "PreToolUse", cwd, "Task").payload.tool_name, "Agent");
  assert.equal(buildHookStdinPreset("copilot", "PermissionRequest", cwd, "Task").payload.tool_name, "Agent");

  // Codex patch and permission shapes follow the resolved tool.
  const codexPatch = buildHookStdinPreset("codex", "PermissionRequest", cwd, "^apply_patch$|^Bash$").payload;
  assert.equal(codexPatch.tool_name, "apply_patch");
  assert.deepEqual(Object.keys(codexPatch.tool_input as Record<string, unknown>), ["command"]);
  const codexPost = buildHookStdinPreset("codex", "PostToolUse", cwd, "^(?:Write|Bash)$").payload;
  assert.equal(codexPost.tool_name, "apply_patch");
  assert.equal(typeof codexPost.tool_response, "string");

  // Prototype-property literals remain plain data strings.
  assert.equal(buildHookStdinPreset("claude", "PreToolUse", cwd, "^constructor$").payload.tool_name, "constructor");
  assert.equal(buildHookStdinPreset("claude", "SubagentStart", cwd, "^toString$").payload.agent_type, "toString");

  // Unsupported, invalid, or pathological regexes fall back cleanly.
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
    "x(^a$)",
    "(?i)resume",
    "\\d+",
    "resume\\",
    "foo bar",
    "((((((((((resume))))))))))",
    "a".repeat(600),
    "^()$",
  ];
  for (const matcher of unsupported) {
    assert.equal(buildHookStdinPreset("claude", "SessionStart", cwd, matcher).payload.source, "startup", `SessionStart ${JSON.stringify(matcher)}`);
    assert.equal(buildHookStdinPreset("codex", "PreToolUse", cwd, matcher).payload.tool_name, "Bash", `PreToolUse ${JSON.stringify(matcher)}`);
  }

  // Bounded expansion handles repeated alternations cleanly without backtracking or blowing up memory.
  const repeated = "(a|b)".repeat(10);
  assert.equal(buildHookStdinPreset("claude", "SessionStart", cwd, repeated).payload.source, "startup");
  assert.equal(buildHookStdinPreset("codex", "PreToolUse", cwd, repeated).payload.tool_name, "aaaaaaaaaa");

  // Unsupported branches with nested parens do not hide valid sibling branches or expose lookahead text.
  assert.equal(buildHookStdinPreset("codex", "PreCompact", cwd, "foo(?i)bar|auto").payload.trigger, "auto");
  assert.equal(buildHookStdinPreset("codex", "SessionStart", cwd, "^(?:(?!resume)startup|clear)$").payload.source, "clear");
});

test("packdeck hooks test previews and runs matcher-selected inputs and preserves explicit stdin overrides", (t) => {
  const cases: ReadonlyArray<{ event: string; matcher: string; field: string; expected: string }> = [
    { event: "SessionStart", matcher: "resume", field: "source", expected: "resume" },
    { event: "PreCompact", matcher: "auto", field: "trigger", expected: "auto" },
    { event: "SessionEnd", matcher: "logout", field: "reason", expected: "logout" },
    { event: "SubagentStart", matcher: "^my-plugin:reviewer$", field: "agent_type", expected: "my-plugin:reviewer" },
    { event: "PreToolUse", matcher: "^apply_patch$", field: "tool_name", expected: "apply_patch" },
    { event: "PreToolUse", matcher: "mcp__filesystem__.*", field: "tool_name", expected: "Bash" },
  ];
  const { root, homes, outFiles } = installHooks(t, "claude", cases);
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
  for (const [index, exp] of cases.entries()) {
    const hook = listed.find((item) => item.rawEvent === exp.event && item.matcher === exp.matcher)!;
    assert.ok(hook, `missing hook ${exp.event} ${exp.matcher}`);
    const preview = JSON.parse(cli("test", hook.id, "--json"));
    assert.equal(JSON.parse(preview.stdinJson)[exp.field], exp.expected, `preview ${exp.event} ${exp.matcher}`);

    const result = JSON.parse(cli("test", hook.id, "--run", "--preview-hash", preview.previewHash, "--json"));
    assert.equal(result.exitCode, 0, `run ${exp.event} ${exp.matcher}`);
    const received = JSON.parse(fs.readFileSync(outFiles[index], "utf8")) as Record<string, unknown>;
    assert.equal(received[exp.field], exp.expected, `received ${exp.event} ${exp.matcher}`);
  }

  const resumeHook = listed.find((item) => item.rawEvent === "SessionStart" && item.matcher === "resume")!;
  const override = JSON.stringify({ hook_event_name: "SessionStart", source: "fork" });
  const overridePreview = JSON.parse(cli("test", resumeHook.id, "--stdin", override, "--json"));
  assert.equal(JSON.parse(overridePreview.stdinJson).source, "fork");
  cli("test", resumeHook.id, "--stdin", override, "--run", "--preview-hash", overridePreview.previewHash, "--json");
  assert.equal(JSON.parse(fs.readFileSync(outFiles[0], "utf8")).source, "fork");
});

test("Codex engine preview and run deliver matcher-selected fields with Codex's documented schema", async (t) => {
  const cases: ReadonlyArray<{ event: string; matcher: string; field: string; expected: string }> = [
    { event: "SessionStart", matcher: "unknown|resume", field: "source", expected: "resume" },
    { event: "PreCompact", matcher: "^auto$", field: "trigger", expected: "auto" },
    { event: "SessionEnd", matcher: "clear", field: "reason", expected: "other" },
    { event: "SubagentStart", matcher: "^explorer$", field: "agent_type", expected: "explorer" },
    { event: "PreToolUse", matcher: "^apply_patch$", field: "tool_name", expected: "apply_patch" },
    { event: "PreToolUse", matcher: "^Edit$", field: "tool_name", expected: "apply_patch" },
    { event: "PreToolUse", matcher: "^Agent$", field: "tool_name", expected: "spawn_agent" },
  ];
  const { engine, ids, outFiles } = installHooks(t, "codex", cases);
  // Grok desktop exposes its four preserved tool and subagent presets so selecting another event does not drop them.
  const cursorPresets = engine.previewHookTest(ids[0], { dialect: "cursor" }).availablePresets.map(({ event }) => event);
  assert.equal(cursorPresets[0], "beforeShellExecution");
  for (const event of ["preToolUse", "postToolUseFailure", "subagentStart", "subagentStop"]) {
    assert.ok(cursorPresets.includes(event), `missing cursor preset ${event}`);
  }
  await Promise.all(cases.map(async (exp, index) => {
    const preview = engine.previewHookTest(ids[index]);
    assert.equal(JSON.parse(preview.stdinJson)[exp.field], exp.expected, `preview ${exp.event} ${exp.matcher}`);
    const res = await engine.runHookTest(ids[index], { confirmed: true, previewHash: preview.previewHash });
    assert.equal(res.exitCode, 0, `run ${exp.event} ${exp.matcher}`);
    const received = JSON.parse(fs.readFileSync(outFiles[index], "utf8")) as Record<string, unknown>;
    assert.equal(received[exp.field], exp.expected, `received ${exp.event} ${exp.matcher}`);
  }));
});
