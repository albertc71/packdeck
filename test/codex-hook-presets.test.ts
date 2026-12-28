import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { CODEX_EVENTS } from "../src/plugin-parts.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

type CodexHook = { event: string; matcher?: string };

// Each hook writes the input it receives to its own file, as a logging hook does.
function codexHooks(t: TestContext, hooks: CodexHook[]) {
  const root = scratchFolder(t, "packdeck-codex-presets-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const script = path.join(root, "record.mjs");
  fs.writeFileSync(script, 'import fs from "node:fs";\nfs.writeFileSync(process.argv[2], fs.readFileSync(0));\n');
  const received = (index: number) => path.join(root, `input-${index}.json`);
  const settings: Record<string, unknown[]> = {};
  for (const [index, { event, matcher }] of hooks.entries()) {
    (settings[event] ??= []).push({
      ...(matcher === undefined ? {} : { matcher }),
      hooks: [{ type: "command", command: `"${process.execPath}" "${script}" "${received(index)}"` }],
    });
  }
  fs.writeFileSync(path.join(homes.codex, "hooks.json"), JSON.stringify({ hooks: settings }));
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    crewEnv: { ...stripAgentEnv(), HOME: root, USERPROFILE: root },
    allowRoots: entityAllowRoots(homes),
    registerWithCli: false,
  });
  const found = engine.hooks({ harness: "codex" });
  const ids = hooks.map((_, index) => found.find((hook) => hook.command?.includes(`input-${index}.json`))!.id);
  return { engine, ids, received: (index: number) => JSON.parse(fs.readFileSync(received(index), "utf8")) };
}

// Intent: testing a Codex hook sends it the fields Codex documents for its event, so a hook that reads the model or the
// turn id works in a test as it does in Codex. Fields and their types: https://learn.chatgpt.com/docs/hooks, "Common
// input fields" and each event's own table. SessionEnd has no model there: the page's example of its input leaves it out.
const common = ["session_id", "transcript_path", "cwd", "hook_event_name"];
const turn = [...common, "model", "turn_id"];
const working = [...turn, "permission_mode"];
const documented: Record<string, string[]> = {
  PreModelRequest: turn,
  PostModelRequest: [...turn, "status", "error", "token_usage"],
  PreToolUse: [...working, "tool_name", "tool_use_id", "tool_input"],
  PermissionRequest: [...working, "tool_name", "tool_input"],
  PostToolUse: [...working, "tool_name", "tool_use_id", "tool_input", "tool_response"],
  PreCompact: [...turn, "trigger"],
  PostCompact: [...turn, "trigger"],
  SessionStart: [...common, "model", "permission_mode", "source"],
  SessionEnd: [...common, "reason"],
  UserPromptSubmit: [...working, "prompt"],
  SubagentStart: [...working, "agent_id", "agent_type"],
  SubagentStop: [...working, "agent_id", "agent_type", "agent_transcript_path", "stop_hook_active", "last_assistant_message"],
  Stop: [...working, "stop_hook_active", "last_assistant_message"],
  Interrupt: working,
};
// The page's values for a field; every other documented field is text here.
const values: Record<string, unknown[]> = {
  permission_mode: ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"],
  source: ["startup", "resume", "clear", "compact", "fork"],
  reason: ["other"],
  trigger: ["manual", "auto"],
  stop_hook_active: [true, false],
};

test("a tested Codex hook on any event receives Codex's documented fields with the values Codex documents", async (t) => {
  const events = Object.keys(documented);
  const { engine, ids, received } = codexHooks(t, events.map((event) => ({ event })));
  await Promise.all(events.map(async (event, index) => {
    const preview = engine.previewHookTest(ids[index]);
    await engine.runHookTest(ids[index], { confirmed: true, previewHash: preview.previewHash });
    const input = received(index);
    assert.deepEqual(Object.keys(input).sort(), documented[event].toSorted(), event);
    assert.equal(input.hook_event_name, event);
    for (const field of documented[event]) {
      if (["error", "token_usage", "tool_input", "tool_response"].includes(field)) continue;
      if (values[field]) assert.ok(values[field].includes(input[field]), `${event} ${field}: ${input[field]}`);
      else assert.ok(typeof input[field] === "string" && input[field], `${event} ${field}: ${input[field]}`);
    }
    if (event === "PostModelRequest") {
      assert.deepEqual([input.status, input.error], ["completed", null]);
      // Codex's generated schema for model-request.command.input requires these counts.
      for (const count of ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"]) {
        assert.ok(Number.isSafeInteger(input.token_usage[count]), count);
      }
    }
  }));
});

// Intent: the same, inside the tool call. The page's tables say Bash and apply_patch use tool_input.command, a hook matched
// by Edit or Write still gets apply_patch, a permission request can carry a description, local tools send the text the
// model sees and MCP tools the MCP call's result.
test("a tested Codex tool hook receives the tool call as Codex documents it", (t) => {
  const matchers = [undefined, "Bash", "Edit|Write", "Write", "mcp__filesystem__read_file"];
  const { engine, ids } = codexHooks(t, matchers.map((matcher) => ({ event: "PreToolUse", matcher })));
  const input = (index: number, event: string) => JSON.parse(engine.previewHookTest(ids[index], { event }).stdinJson);
  const shell = ["Bash", ["command"], ["command", "description"], "string"];
  const patch = ["apply_patch", ["command"], ["command"], "string"];
  for (const [index, expected] of [shell, shell, patch, patch].entries()) {
    const [before, asked, after] = ["PreToolUse", "PermissionRequest", "PostToolUse"].map((event) => input(index, event));
    assert.deepEqual(
      [before.tool_name, Object.keys(before.tool_input), Object.keys(asked.tool_input), typeof after.tool_response],
      expected,
      `matcher ${matchers[index] ?? "none"}`,
    );
    assert.deepEqual([asked.tool_name, after.tool_name, after.tool_input], [before.tool_name, before.tool_name, before.tool_input]);
  }
  const mcp = input(4, "PostToolUse");
  assert.deepEqual([mcp.tool_name, mcp.tool_response.content?.[0]?.type], ["mcp__filesystem__read_file", "text"]);
});

// Rule: tested as Codex, a hook is offered every event Codex has, and its input names the chosen event as Codex spells it
// and has exactly the fields Codex documents for that event, however the event is spelled and whatever the matcher.
test("bounded check: a hook tested as Codex gets exactly the documented fields (every Codex event, 4 spellings, 6 matchers)", (t) => {
  const matchers = [undefined, "*", "Bash", "apply_patch|Edit", "Edit|Write", "mcp__filesystem__read_file"];
  const { engine, ids } = codexHooks(t, matchers.map((matcher) => ({ event: "PreToolUse", matcher })));
  const offered = engine.previewHookTest(ids[0]).availablePresets.map(({ event }) => event);
  assert.deepEqual(offered.toSorted(), [...CODEX_EVENTS].sort());
  for (const event of CODEX_EVENTS) {
    const words = event.split(/(?=[A-Z])/).map((word) => word.toLowerCase());
    for (const spelling of [event, words.join("_"), words.join("-"), words.join("")]) {
      for (const id of ids) {
        const preview = engine.previewHookTest(id, { event: spelling });
        const input = JSON.parse(preview.stdinJson);
        assert.deepEqual(
          [preview.event, input.hook_event_name, Object.keys(input).sort()],
          [event, event, documented[event].toSorted()],
          `${spelling}, matcher ${preview.hook.matcher || "none"}`,
        );
      }
    }
  }
});
