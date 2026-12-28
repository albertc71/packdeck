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

// Intent: testing a Codex hook on one of these events sends it what Codex documents for that event, not a
// tool call. Fields and their values: https://learn.chatgpt.com/docs/hooks, "Common input fields" and each event's own.
const common = ["session_id", "transcript_path", "cwd", "hook_event_name", "model", "turn_id"];
const documented: Record<string, string[]> = {
  PreModelRequest: common,
  PostModelRequest: [...common, "status", "error", "token_usage"],
  Interrupt: [...common, "permission_mode"],
};

test("a tested Codex hook on PreModelRequest, PostModelRequest or Interrupt receives the fields Codex documents for it", async (t) => {
  const events = Object.keys(documented);
  const { engine, ids, received } = codexHooks(t, events.map((event) => ({ event })));
  for (const [index, event] of events.entries()) {
    const preview = engine.previewHookTest(ids[index]);
    await engine.runHookTest(ids[index], { confirmed: true, previewHash: preview.previewHash });
    const input = received(index);
    assert.deepEqual(Object.keys(input).sort(), documented[event].toSorted(), event);
    assert.equal(input.hook_event_name, event);
    for (const field of ["session_id", "transcript_path", "cwd", "model", "turn_id"]) assert.equal(typeof input[field], "string", `${event} ${field}`);
    if (event === "Interrupt") assert.ok(["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"].includes(input.permission_mode));
    if (event === "PostModelRequest") {
      assert.deepEqual([input.status, input.error], ["completed", null]);
      // Codex's generated schema for model-request.command.input requires these counts.
      for (const count of ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"]) {
        assert.ok(Number.isSafeInteger(input.token_usage[count]), count);
      }
    }
  }
});

// Rule: tested as Codex, a hook is offered every event Codex has, and its input names the chosen event as Codex spells it
// and describes a tool call only on Codex's three tool events, however the event is spelled and whatever the matcher.
test("bounded check: a hook tested as Codex gets a tool call on the tool events alone (every Codex event, 4 spellings, 4 matchers)", (t) => {
  const toolEvents = ["PreToolUse", "PermissionRequest", "PostToolUse"];
  const matchers = [undefined, "*", "Bash", "apply_patch|Edit"];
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
          [preview.event, input.hook_event_name, "tool_name" in input, "tool_input" in input],
          [event, event, toolEvents.includes(event), toolEvents.includes(event)],
          `${spelling}, matcher ${preview.hook.matcher || "none"}`,
        );
      }
    }
  }
});
