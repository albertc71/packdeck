// Intent: choosing a test preset keeps the hook's own event: Grok Build desktop (cursor) postToolUse and sessionEnd
// are not tested as afterShellExecution and stop, and GitHub Copilot CLI postToolUseFailure is not tested as
// errorOccurred. Field schemas: https://cursor.com/docs/hooks and https://docs.github.com/en/copilot/reference/hooks-reference.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { fileOnlyEnv, stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

function setupHooks(t: TestContext, matchers: Array<string | undefined>) {
  const root = scratchFolder(t, "packdeck-hook-presets-");
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  fs.mkdirSync(homes.cursor!, { recursive: true });
  fs.mkdirSync(homes.copilot!, { recursive: true });
  fs.mkdirSync(homes.grokSystem, { recursive: true });

  const script = path.join(root, "record-and-deny.mjs");
  fs.writeFileSync(
    script,
    [
      'import fs from "node:fs";',
      "const [label, outFile] = process.argv.slice(2);",
      'fs.writeFileSync(outFile, fs.readFileSync(0, "utf8"), "utf8");',
      'process.stderr.write(`Blocked by ${label} guard\\n`);',
      "process.exit(2);",
    ].join("\n") + "\n",
  );

  const outFile = (name: string) => path.join(root, `${name}.json`);
  const cmd = (label: string, name: string) =>
    `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(label)} ${JSON.stringify(outFile(name))}`;

  const cursorPostToolUse = matchers.map((matcher, idx) => ({
    ...(matcher === undefined ? {} : { matcher }),
    command: cmd(`cursor-postToolUse-${idx}`, `cursor-postToolUse-${idx}`),
  }));
  fs.writeFileSync(
    path.join(homes.cursor!, "hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: {
        postToolUse: cursorPostToolUse,
        sessionEnd: [{ command: cmd("cursor-sessionEnd", "cursor-sessionEnd") }],
      },
    }),
  );

  const copilotPostToolUseFailure = matchers.map((matcher, idx) => ({
    ...(matcher === undefined ? {} : { matcher }),
    type: "command",
    command: cmd(`copilot-postToolUseFailure-${idx}`, `copilot-postToolUseFailure-${idx}`),
  }));
  fs.writeFileSync(
    path.join(homes.copilot!, "hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: {
        postToolUseFailure: copilotPostToolUseFailure,
      },
    }),
  );

  const engine = openEngine({
    home: homes.packdeck,
    homes,
    crewEnv: { ...stripAgentEnv(), HOME: root, USERPROFILE: root },
    allowRoots: entityAllowRoots(homes),
    registerWithCli: false,
  });

  return { root, homes, engine, outFile };
}

function eventSpellings(event: string): string[] {
  const words = event.split(/(?=[A-Z])/).map((w) => w.toLowerCase());
  return [event, words.join("_"), words.join("-"), words.join("")];
}

const CURSOR_COMMON_KEYS = ["conversation_id", "generation_id", "hook_event_name", "workspace_roots", "cwd"];
const DOCUMENTED_KEYS: Record<string, string[]> = {
  "cursor:postToolUse": [...CURSOR_COMMON_KEYS, "tool_name", "tool_input", "tool_output", "tool_use_id", "duration"],
  "cursor:sessionEnd": [...CURSOR_COMMON_KEYS, "session_id", "reason", "duration_ms", "is_background_agent", "final_status"],
  "copilot:postToolUseFailure": ["sessionId", "timestamp", "cwd", "toolName", "toolArgs", "error"],
};
const CURSOR_TOOL_BY_MATCHER: Record<string, string> = {
  "": "Shell",
  "*": "Shell",
  Bash: "Shell",
  Edit: "Write",
  MultiEdit: "Write",
  "Read|Write": "Read",
  "MCP:search": "MCP:search",
  "constructor|Shell": "constructor",
};

function assertPresetPayload(
  dialect: "cursor" | "copilot",
  event: string,
  matcher: string | undefined,
  input: Record<string, unknown>,
  label: string,
) {
  const key = `${dialect}:${event}`;
  const expectedKeys = DOCUMENTED_KEYS[key];
  if (expectedKeys) {
    assert.deepEqual(Object.keys(input).sort(), expectedKeys.toSorted(), label);
    if (key === "cursor:postToolUse") {
      assert.equal(input.hook_event_name, "postToolUse", label);
      assert.equal(input.tool_name, CURSOR_TOOL_BY_MATCHER[matcher ?? ""], label);
      assert.equal(typeof input.tool_input, "object", label);
      assert.ok(input.tool_input !== null && !Array.isArray(input.tool_input), label);
      assert.equal(typeof input.tool_output, "string", label);
      assert.doesNotThrow(() => JSON.parse(input.tool_output as string), label);
      assert.equal(typeof input.tool_use_id, "string", label);
      assert.equal(typeof input.duration, "number", label);
    } else if (key === "cursor:sessionEnd") {
      assert.equal(input.hook_event_name, "sessionEnd", label);
      assert.equal(typeof input.session_id, "string", label);
      assert.ok(["completed", "aborted", "error", "window_close", "user_close"].includes(input.reason as string), label);
      assert.equal(typeof input.duration_ms, "number", label);
      assert.equal(typeof input.is_background_agent, "boolean", label);
      assert.equal(typeof input.final_status, "string", label);
    } else {
      assert.equal("hookEventName" in input, false, label);
      assert.equal(typeof input.sessionId, "string", label);
      assert.equal(typeof input.timestamp, "number", label);
      assert.equal(typeof input.cwd, "string", label);
      assert.equal(typeof input.toolName, "string", label);
      assert.ok((input.toolName as string).length > 0, label);
      assert.equal(typeof input.toolArgs, "object", label);
      assert.ok(input.toolArgs !== null && !Array.isArray(input.toolArgs), label);
      assert.equal(typeof input.error, "string", label);
    }
    return;
  }
  // Neighbors: assert event identity and one distinguishing field without pinning undocumented keys.
  if (key === "cursor:afterShellExecution") {
    assert.equal(input.hook_event_name, "afterShellExecution", label);
    assert.ok("command" in input && !("tool_output" in input), label);
  } else if (key === "cursor:stop") {
    assert.equal(input.hook_event_name, "stop", label);
    assert.ok("status" in input && !("duration_ms" in input), label);
  } else {
    assert.equal(key, "copilot:errorOccurred", label);
    assert.equal(typeof input.error, "object", label);
    assert.ok(input.error !== null && !Array.isArray(input.error) && !("toolArgs" in input), label);
  }
}

// Rule: choosing or previewing Grok Build desktop postToolUse, sessionEnd, afterShellExecution, or stop, or GitHub
// Copilot CLI postToolUseFailure or errorOccurred, in camelCase, snake_case, kebab-case, or lowercase with any matcher,
// keeps that exact event name and emits its own payload fields instead of aliasing it to another event.
test("bounded check: Grok Build desktop and Copilot preset events keep their own names and payloads (6 events, 4 spellings, 8 matchers)", (t) => {
  const matchers: Array<string | undefined> = [undefined, "*", "Bash", "Edit", "MultiEdit", "Read|Write", "MCP:search", "constructor|Shell"];
  const { engine } = setupHooks(t, matchers);

  const cursorHooks = engine.hooks({ harness: "cursor" });
  const copilotHooks = engine.hooks({ harness: "copilot" });
  const cursorIds = matchers.map((_, idx) => cursorHooks.find((h) => h.command?.includes(`cursor-postToolUse-${idx}.json`))!.id);
  const copilotIds = matchers.map((_, idx) => copilotHooks.find((h) => h.command?.includes(`copilot-postToolUseFailure-${idx}.json`))!.id);

  const cursorOffered = engine.previewHookTest(cursorIds[0]).availablePresets.map(({ event }) => event);
  for (const event of ["postToolUse", "sessionEnd", "afterShellExecution", "stop"]) {
    assert.ok(cursorOffered.includes(event), `cursor availablePresets should include ${event}`);
  }
  const copilotOffered = engine.previewHookTest(copilotIds[0]).availablePresets.map(({ event }) => event);
  for (const event of ["postToolUseFailure", "errorOccurred"]) {
    assert.ok(copilotOffered.includes(event), `copilot availablePresets should include ${event}`);
  }

  const cases: Array<{ dialect: "cursor" | "copilot"; events: string[]; ids: string[] }> = [
    { dialect: "cursor", events: ["postToolUse", "sessionEnd", "afterShellExecution", "stop"], ids: cursorIds },
    { dialect: "copilot", events: ["postToolUseFailure", "errorOccurred"], ids: copilotIds },
  ];

  let checked = 0;
  for (const { dialect, events, ids } of cases) {
    for (const event of events) {
      for (const spelling of eventSpellings(event)) {
        for (const [idx, id] of ids.entries()) {
          const matcher = matchers[idx];
          const label = `${dialect} ${event} spelling=${spelling} matcher=${matcher ?? "none"}`;
          const preview = engine.previewHookTest(id, { dialect, event: spelling });
          assert.equal(preview.event, event, label);
          const input = JSON.parse(preview.stdinJson) as Record<string, unknown>;
          assertPresetPayload(dialect, event, matcher, input, label);
          checked += 1;
        }
      }
    }
  }
  assert.equal(checked, 192);

  // Scoped translation: beforeMCPExecution keeps literal Edit instead of remapping it to Write.
  const editIdx = matchers.indexOf("Edit");
  const mcpPreview = engine.previewHookTest(cursorIds[editIdx], { dialect: "cursor", event: "beforeMCPExecution" });
  const mcpInput = JSON.parse(mcpPreview.stdinJson) as { tool_name: string; tool_input: Record<string, unknown> };
  assert.equal(mcpPreview.event, "beforeMCPExecution");
  assert.equal(mcpInput.tool_name, "Edit");
  assert.ok("old_string" in mcpInput.tool_input && !("content" in mcpInput.tool_input));

  // Own-key lookup on Antigravity as well: literal constructor does not hit Object.prototype.
  const ctorIdx = matchers.indexOf("constructor|Shell");
  const agyPreview = engine.previewHookTest(cursorIds[ctorIdx], { dialect: "antigravity", event: "PreToolUse" });
  const agyInput = JSON.parse(agyPreview.stdinJson) as { toolCall: { name: string } };
  assert.equal(agyInput.toolCall.name, "constructor");
});

test("packdeck hooks test keeps each hook's own event and payload for Grok Build desktop postToolUse, sessionEnd and Copilot postToolUseFailure", (t) => {
  const { root, homes, outFile } = setupHooks(t, [undefined]);
  const env = { ...fileOnlyEnv(root), PACKDECK_GROK_SYSTEM_DIR: homes.grokSystem };
  const packdeck = (...args: string[]) => {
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

  const installed: Array<{ id: string; rootId: string; rawEvent?: string; event: string }> = JSON.parse(packdeck("list", "--json"));
  const find = (rootId: string, rawEvent: string) => installed.find((h) => h.rootId === rootId && (h.rawEvent ?? h.event) === rawEvent)!.id;

  const scenarios: Array<{
    dialect: "cursor" | "copilot";
    agentLabel: string;
    rawEvent: string;
    neighbor: string;
    outName: string;
  }> = [
    { dialect: "cursor", agentLabel: "Grok Build desktop", rawEvent: "postToolUse", neighbor: "afterShellExecution", outName: "cursor-postToolUse-0" },
    { dialect: "cursor", agentLabel: "Grok Build desktop", rawEvent: "sessionEnd", neighbor: "stop", outName: "cursor-sessionEnd" },
    { dialect: "copilot", agentLabel: "GitHub Copilot CLI", rawEvent: "postToolUseFailure", neighbor: "errorOccurred", outName: "copilot-postToolUseFailure-0" },
  ];

  for (const s of scenarios) {
    const id = find(s.dialect, s.rawEvent);
    const logPath = outFile(s.outName);
    for (const variant of [
      { expectedEvent: s.rawEvent, extra: [] as string[] },
      { expectedEvent: s.rawEvent, extra: ["--preset", s.rawEvent] },
      { expectedEvent: s.neighbor, extra: ["--preset", s.neighbor] },
    ]) {
      const label = `${s.dialect} ${s.rawEvent} ${variant.extra.join(" ") || "default"}`;
      const preview = JSON.parse(packdeck("test", id, "--preview", "--json", ...variant.extra));
      assert.equal(preview.event, variant.expectedEvent, label);

      fs.rmSync(logPath, { force: true });
      const out = packdeck("test", id, "--run", "--preview-hash", preview.previewHash, ...variant.extra);
      const verdictLines = out.split("\n").filter((line) => /^(Verdict|Blocking|Status):/.test(line));
      assert.equal(verdictLines[0], "Verdict:  deny (does not block)", label);
      assert.equal(verdictLines[1], `Blocking: A hook cannot block ${variant.expectedEvent} in ${s.agentLabel}.`, label);
      assert.match(verdictLines[2] ?? "", new RegExp(`dialect: ${s.dialect}\\s+event: ${variant.expectedEvent}$`), label);

      assert.ok(fs.existsSync(logPath), `hook script wrote stdin log for ${label}`);
      const received = JSON.parse(fs.readFileSync(logPath, "utf8")) as Record<string, unknown>;
      assertPresetPayload(s.dialect, variant.expectedEvent, undefined, received, label);
    }
  }
});
