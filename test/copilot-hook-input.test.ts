// Intent (PACK-1511): Test Run and packdeck hooks test give a Copilot hook the input that Copilot sends for the event
// name as configured (https://docs.github.com/en/copilot/reference/hooks-reference): snake_case fields, an ISO 8601
// timestamp, hook_event_name and Claude tool names for PascalCase names, and camelCase fields, a numeric millisecond
// timestamp and runtime tool names for camelCase names.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildHookStdinPreset } from "../src/hook-runner.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// Typed directly from https://docs.github.com/en/copilot/reference/hooks-reference ("Hook event input payloads" and
// "Claude-format matchers (PascalCase PreToolUse)"), never computed from the code under test.
const PASCAL_TOOL_EVENTS = ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest"] as const;
const CAMEL_TOOL_EVENTS = ["preToolUse", "postToolUse", "postToolUseFailure", "permissionRequest"] as const;

const EXPECTED_KEYS: Record<string, readonly string[]> = {
  // camelCase format
  preToolUse: ["sessionId", "timestamp", "cwd", "toolName", "toolArgs"],
  permissionRequest: ["sessionId", "timestamp", "cwd", "toolName", "toolInput"],
  postToolUse: ["sessionId", "timestamp", "cwd", "toolName", "toolArgs", "toolResult"],
  postToolUseFailure: ["sessionId", "timestamp", "cwd", "toolName", "toolArgs", "error"],
  userPromptSubmitted: ["sessionId", "timestamp", "cwd", "prompt"],
  userPromptTransformed: ["sessionId", "timestamp", "cwd", "prompt", "transformedPrompt"],
  sessionStart: ["sessionId", "timestamp", "cwd", "source", "initialPrompt"],
  sessionEnd: ["sessionId", "timestamp", "cwd", "reason"],
  agentStop: ["sessionId", "timestamp", "cwd", "transcriptPath", "stopReason", "stop_hook_active"],
  subagentStart: ["sessionId", "timestamp", "cwd", "transcriptPath", "agentName", "agentDisplayName", "agentDescription"],
  subagentStop: ["sessionId", "timestamp", "cwd", "transcriptPath", "agentId", "agentType", "agentName", "agentDisplayName", "response", "stopReason"],
  preCompact: ["sessionId", "timestamp", "cwd", "transcriptPath", "trigger", "customInstructions"],
  notification: ["sessionId", "timestamp", "cwd", "hook_event_name", "message", "title", "notification_type"],
  errorOccurred: ["sessionId", "timestamp", "cwd", "error", "errorContext", "recoverable"],
  // PascalCase (VS Code compatible) format
  PreToolUse: ["hook_event_name", "session_id", "timestamp", "cwd", "tool_name", "tool_input"],
  PermissionRequest: ["hook_event_name", "session_id", "timestamp", "cwd", "tool_name", "tool_input"],
  PostToolUse: ["hook_event_name", "session_id", "timestamp", "cwd", "tool_name", "tool_input", "tool_result"],
  PostToolUseFailure: ["hook_event_name", "session_id", "timestamp", "cwd", "tool_name", "tool_input", "error"],
  UserPromptSubmit: ["hook_event_name", "session_id", "timestamp", "cwd", "prompt"],
  SessionStart: ["hook_event_name", "session_id", "timestamp", "cwd", "source", "initial_prompt"],
  SessionEnd: ["hook_event_name", "session_id", "timestamp", "cwd", "reason"],
  Stop: ["hook_event_name", "session_id", "timestamp", "cwd", "transcript_path", "stop_reason", "stop_hook_active"],
  SubagentStart: ["hook_event_name", "session_id", "timestamp", "cwd", "transcript_path", "agent_name", "agent_display_name", "agent_description"],
  SubagentStop: ["hook_event_name", "session_id", "timestamp", "cwd", "transcript_path", "agent_id", "agent_type", "agent_name", "agent_display_name", "last_assistant_message", "stop_reason"],
  PreCompact: ["hook_event_name", "session_id", "timestamp", "cwd", "transcript_path", "trigger", "custom_instructions"],
  Notification: ["hook_event_name", "session_id", "timestamp", "cwd", "message", "title", "notification_type"],
  ErrorOccurred: ["hook_event_name", "session_id", "timestamp", "cwd", "error", "error_context", "recoverable"],
};

const MATCHER_TOOL_EXPECTATIONS: ReadonlyArray<{ matcher: string; pascalTool: string; camelTool: string }> = [
  { matcher: "", pascalTool: "Bash", camelTool: "bash" },
  { matcher: "*", pascalTool: "Bash", camelTool: "bash" },
  { matcher: "**", pascalTool: "Bash", camelTool: "bash" },
  { matcher: "bash", pascalTool: "Bash", camelTool: "bash" },
  { matcher: "powershell", pascalTool: "Bash", camelTool: "powershell" },
  { matcher: "view", pascalTool: "Read", camelTool: "view" },
  { matcher: "create", pascalTool: "Write", camelTool: "create" },
  { matcher: "edit", pascalTool: "Edit", camelTool: "edit" },
  { matcher: "str_replace_editor", pascalTool: "Edit", camelTool: "str_replace_editor" },
  { matcher: "apply_patch", pascalTool: "Edit", camelTool: "apply_patch" },
  { matcher: "grep", pascalTool: "Grep", camelTool: "grep" },
  { matcher: "rg", pascalTool: "Grep", camelTool: "rg" },
  { matcher: "glob", pascalTool: "Glob", camelTool: "glob" },
  { matcher: "web_fetch", pascalTool: "WebFetch", camelTool: "web_fetch" },
  { matcher: "web_search", pascalTool: "WebSearch", camelTool: "web_search" },
  { matcher: "ask_user", pascalTool: "AskUserQuestion", camelTool: "ask_user" },
  { matcher: "update_todo", pascalTool: "TodoWrite", camelTool: "update_todo" },
  { matcher: "task", pascalTool: "Agent", camelTool: "task" },
  { matcher: "Bash", pascalTool: "Bash", camelTool: "bash" },
  { matcher: "Read", pascalTool: "Read", camelTool: "view" },
  { matcher: "Write", pascalTool: "Write", camelTool: "create" },
  { matcher: "Edit", pascalTool: "Edit", camelTool: "edit" },
  { matcher: "Grep", pascalTool: "Grep", camelTool: "grep" },
  { matcher: "Glob", pascalTool: "Glob", camelTool: "glob" },
  { matcher: "WebFetch", pascalTool: "WebFetch", camelTool: "web_fetch" },
  { matcher: "WebSearch", pascalTool: "WebSearch", camelTool: "web_search" },
  { matcher: "AskUserQuestion", pascalTool: "AskUserQuestion", camelTool: "ask_user" },
  { matcher: "TodoWrite", pascalTool: "TodoWrite", camelTool: "update_todo" },
  { matcher: "Agent", pascalTool: "Agent", camelTool: "task" },
  { matcher: "Task", pascalTool: "Task", camelTool: "task" },
  { matcher: "view|edit", pascalTool: "Read", camelTool: "view" },
  { matcher: "Edit|Write", pascalTool: "Edit", camelTool: "edit" },
  { matcher: "mcp__github__get_issue", pascalTool: "mcp__github__get_issue", camelTool: "mcp__github__get_issue" },
];

// Rule: For every Copilot event documented on GitHub's hooks reference and every tool in Copilot's runtime/Claude tool
// table, buildHookStdinPreset gives a Copilot hook the exact event name, field names, timestamp format and tool name
// that Copilot documents for the configured spelling.
test("bounded check: Copilot hook presets match GitHub's documented camelCase and PascalCase schemas across all 27 events and 33 matchers", (t) => {
  const cwd = "/tmp/packdeck-copilot-workspace";
  let checked = 0;

  for (const [event, keys] of Object.entries(EXPECTED_KEYS)) {
    const pascal = /^[A-Z]/.test(event);
    for (const { matcher, pascalTool, camelTool } of MATCHER_TOOL_EXPECTATIONS) {
      const preset = buildHookStdinPreset("copilot", event, cwd, matcher);
      const payload = preset.payload;
      const label = `${event} (matcher=${JSON.stringify(matcher)})`;

      assert.equal(preset.dialect, "copilot", label);
      assert.equal(preset.event, event, label);
      assert.deepEqual(Object.keys(payload).sort(), [...keys].sort(), `${label}: payload keys`);
      assert.equal(payload.cwd, cwd, `${label}: cwd`);
      assert.equal("hookEventName" in payload, false, `${label}: camelCase/PascalCase Copilot payloads never include hookEventName`);

      if (pascal) {
        assert.equal(payload.hook_event_name, event, `${label}: hook_event_name`);
        assert.equal(typeof payload.session_id, "string", `${label}: session_id`);
        assert.equal(typeof payload.timestamp, "string", `${label}: ISO timestamp type`);
        assert.match(payload.timestamp as string, ISO_RE, `${label}: ISO timestamp format`);
        assert.equal(new Date(payload.timestamp as string).toISOString(), payload.timestamp, `${label}: ISO round-trip`);
      } else {
        assert.equal(typeof payload.sessionId, "string", `${label}: sessionId`);
        assert.equal(typeof payload.timestamp, "number", `${label}: numeric timestamp type`);
        assert.ok(Number.isFinite(payload.timestamp as number) && (payload.timestamp as number) > 0, `${label}: numeric timestamp value`);
        if (event === "notification") {
          assert.equal(payload.hook_event_name, "Notification", `${label}: notification hook_event_name`);
        } else {
          assert.equal("hook_event_name" in payload, false, `${label}: camelCase payload omits hook_event_name`);
        }
      }

      if ((PASCAL_TOOL_EVENTS as readonly string[]).includes(event)) {
        assert.equal(payload.tool_name, pascalTool, `${label}: PascalCase tool_name`);
        assert.equal(typeof payload.tool_input, "object", `${label}: tool_input object`);
        if (event === "PostToolUse") {
          assert.deepEqual(payload.tool_result, { result_type: "success", text_result_for_llm: "hello\n" }, `${label}: tool_result`);
        }
      }
      if ((CAMEL_TOOL_EVENTS as readonly string[]).includes(event)) {
        assert.equal(payload.toolName, camelTool, `${label}: camelCase toolName`);
        if (event === "permissionRequest") {
          assert.equal(typeof payload.toolInput, "object", `${label}: permissionRequest toolInput`);
        } else {
          assert.equal(typeof payload.toolArgs, "object", `${label}: toolArgs`);
        }
        if (event === "postToolUse") {
          assert.deepEqual(payload.toolResult, { resultType: "success", textResultForLlm: "hello\n" }, `${label}: toolResult`);
        }
      }
      if (event === "SubagentStop") {
        assert.equal(typeof payload.last_assistant_message, "string", `${label}: last_assistant_message`);
        assert.equal(payload.stop_reason, "end_turn", `${label}: stop_reason`);
        assert.equal("tool_name" in payload || "toolName" in payload || "toolArgs" in payload, false, `${label}: not a tool call`);
      }
      if (event === "subagentStop") {
        assert.equal(typeof payload.response, "string", `${label}: response`);
        assert.equal(payload.stopReason, "end_turn", `${label}: stopReason`);
      }
      if (event === "ErrorOccurred") {
        assert.equal(payload.error_context, "tool_execution", `${label}: error_context`);
        assert.equal(typeof payload.recoverable, "boolean", `${label}: recoverable`);
      }
      if (event === "errorOccurred") {
        assert.equal(payload.errorContext, "tool_execution", `${label}: errorContext`);
        assert.equal(typeof payload.recoverable, "boolean", `${label}: recoverable`);
      }
      checked += 1;
    }
  }

  // Normalization of snake_case, standalone HookScript, and unknown PascalCase/camelCase names.
  for (const [raw, expectedEvent] of [
    ["", "preToolUse"],
    ["HookScript", "preToolUse"],
    ["pre_tool_use", "preToolUse"],
    ["post_tool_use", "postToolUse"],
    ["post_tool_use_failure", "postToolUseFailure"],
    ["user_prompt_submit", "userPromptSubmitted"],
    ["user_prompt_submitted", "userPromptSubmitted"],
    ["session_start", "sessionStart"],
    ["session_end", "sessionEnd"],
    ["stop", "Stop"],
    ["agent_stop", "agentStop"],
    ["subagent_stop", "subagentStop"],
    ["pre_compact", "preCompact"],
    ["permission_request", "permissionRequest"],
    ["error_occurred", "errorOccurred"],
  ] as const) {
    const preset = buildHookStdinPreset("copilot", raw, cwd);
    assert.equal(preset.event, expectedEvent, `normalized ${raw}`);
    checked += 1;
  }

  const unknownPascal = buildHookStdinPreset("copilot", "CustomEvent", cwd);
  assert.equal(unknownPascal.event, "CustomEvent");
  assert.equal(unknownPascal.payload.hook_event_name, "CustomEvent");
  assert.match(String(unknownPascal.payload.timestamp), ISO_RE);
  assert.equal(unknownPascal.payload.tool_name, "Bash");

  const unknownCamel = buildHookStdinPreset("copilot", "customEvent", cwd);
  assert.equal(unknownCamel.event, "customEvent");
  assert.equal(typeof unknownCamel.payload.timestamp, "number");
  assert.equal(unknownCamel.payload.toolName, "bash");
  assert.equal("hook_event_name" in unknownCamel.payload, false);
  assert.equal("hookEventName" in unknownCamel.payload, false);
  checked += 2;

  t.diagnostic(`${checked} cases`);
});

test("packdeck hooks test gives Copilot hooks the documented input for their configured PascalCase or camelCase event name", (t) => {
  const root = scratchFolder(t, "packdeck-copilot-input-cli-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  fs.mkdirSync(homes.copilot!, { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });

  const script = path.join(root, "strict-copilot-hook.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import path from "node:path";
const [expectedEvent, expectedTool] = process.argv.slice(2);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const iso = typeof input.timestamp === "string" && /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$/.test(input.timestamp) && new Date(input.timestamp).toISOString() === input.timestamp;
const numTs = typeof input.timestamp === "number" && Number.isFinite(input.timestamp) && input.timestamp > 0;
const sameKeys = (want) => JSON.stringify(Object.keys(input).sort()) === JSON.stringify([...want].sort());
let ok = false;
if (expectedEvent === "PreToolUse") {
  ok = sameKeys(["hook_event_name", "session_id", "timestamp", "cwd", "tool_name", "tool_input"]) &&
    input.hook_event_name === "PreToolUse" && iso && input.tool_name === expectedTool && input.cwd === process.cwd();
} else if (expectedEvent === "preToolUse") {
  ok = sameKeys(["sessionId", "timestamp", "cwd", "toolName", "toolArgs"]) &&
    numTs && input.toolName === expectedTool && input.cwd === process.cwd();
} else if (expectedEvent === "SubagentStop") {
  ok = sameKeys(["hook_event_name", "session_id", "timestamp", "cwd", "transcript_path", "agent_id", "agent_type", "agent_name", "agent_display_name", "last_assistant_message", "stop_reason"]) &&
    input.hook_event_name === "SubagentStop" && iso && input.stop_reason === "end_turn" && typeof input.last_assistant_message === "string" && input.transcript_path === path.join(process.cwd(), ".copilot-transcript.jsonl");
} else if (expectedEvent === "subagentStop") {
  ok = sameKeys(["sessionId", "timestamp", "cwd", "transcriptPath", "agentId", "agentType", "agentName", "agentDisplayName", "response", "stopReason"]) &&
    numTs && input.stopReason === "end_turn" && typeof input.response === "string";
} else if (expectedEvent === "PostToolUse") {
  ok = sameKeys(["hook_event_name", "session_id", "timestamp", "cwd", "tool_name", "tool_input", "tool_result"]) &&
    input.hook_event_name === "PostToolUse" && iso && input.tool_name === expectedTool && input.tool_result?.result_type === "success";
} else if (expectedEvent === "SessionStart") {
  ok = sameKeys(["hook_event_name", "session_id", "timestamp", "cwd", "source", "initial_prompt"]) &&
    input.hook_event_name === "SessionStart" && iso && input.source === "new";
} else if (expectedEvent === "UserPromptSubmit") {
  ok = sameKeys(["hook_event_name", "session_id", "timestamp", "cwd", "prompt"]) &&
    input.hook_event_name === "UserPromptSubmit" && iso && typeof input.prompt === "string";
}
if (!ok) {
  process.stderr.write("Unexpected input for " + expectedEvent + ": " + JSON.stringify(input) + "\\n");
  console.log("{}");
  process.exit(0);
}
if (expectedEvent === "PreToolUse" || expectedEvent === "preToolUse") {
  console.log(JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: "Denied " + expectedTool }));
} else if (expectedEvent === "SubagentStop" || expectedEvent === "subagentStop") {
  console.log(JSON.stringify({ decision: "block", reason: "Finish remaining checks." }));
} else {
  console.log("{}");
}
`,
  );

  const entry = (event: string, tool = "none", matcher?: string) => ({
    type: "command",
    ...(matcher ? { matcher } : {}),
    command: `"${process.execPath}" "${script}" ${event} ${tool}`,
  });

  fs.writeFileSync(
    path.join(homes.copilot!, "hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: {
        PreToolUse: [entry("PreToolUse", "Bash"), entry("PreToolUse", "Read", "view|edit")],
        preToolUse: [entry("preToolUse", "bash"), entry("preToolUse", "view", "Read|Write")],
        PostToolUse: [entry("PostToolUse", "Bash")],
        SessionStart: [entry("SessionStart")],
        UserPromptSubmit: [entry("UserPromptSubmit")],
        SubagentStop: [entry("SubagentStop")],
        subagentStop: [entry("subagentStop")],
      },
    }),
  );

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

  const listed: Array<{ id: string; rawEvent?: string; matcher: string; command?: string }> = JSON.parse(cli("list", "--harness", "copilot", "--json"));
  const find = (rawEvent: string, matcher = "") =>
    listed.find((h) => h.rawEvent === rawEvent && (h.matcher === matcher || (!matcher && (h.matcher === "" || h.matcher === "*"))))!.id;

  const checkRun = (id: string, expectedEvent: string, expectedVerdict: "deny" | "allow", expectedBlocks: boolean, expectedNote?: string) => {
    const preview = JSON.parse(cli("test", id, "--json"));
    assert.equal(preview.event, expectedEvent);
    const result = JSON.parse(cli("test", id, "--run", "--preview-hash", preview.previewHash, "--json"));
    assert.equal(result.event, expectedEvent);
    assert.equal(result.stderr, "", `${expectedEvent} stderr`);
    assert.equal(result.verdict.kind, expectedVerdict, `${expectedEvent} verdict kind`);
    assert.equal(result.verdict.blocksAction, expectedBlocks, `${expectedEvent} blocksAction`);
    assert.equal(result.verdict.blockNote, expectedNote, `${expectedEvent} blockNote`);
  };

  checkRun(find("PreToolUse"), "PreToolUse", "deny", true);
  checkRun(find("PreToolUse", "view|edit"), "PreToolUse", "deny", true);
  checkRun(find("preToolUse"), "preToolUse", "deny", true);
  checkRun(find("preToolUse", "Read|Write"), "preToolUse", "deny", true);
  checkRun(find("SubagentStop"), "SubagentStop", "deny", true);
  checkRun(find("subagentStop"), "subagentStop", "deny", true);
  checkRun(find("PostToolUse"), "PostToolUse", "allow", false, "A hook cannot block PostToolUse in GitHub Copilot CLI.");
  checkRun(find("SessionStart"), "SessionStart", "allow", false, "A hook cannot block SessionStart in GitHub Copilot CLI.");
  checkRun(find("UserPromptSubmit"), "UserPromptSubmit", "allow", false, "A hook cannot block UserPromptSubmit in GitHub Copilot CLI.");
});
