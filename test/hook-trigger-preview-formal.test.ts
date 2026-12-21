// Bounded formal check and integration tests for Claude Code hook trigger preview.
// Verifies documented rules from https://code.claude.com/docs/en/hooks.md across
// an exhaustive finite grid of dialects, events, matchers, tool names, and conditions,
// plus real scanHooks / stash / library hook extraction with zero runner invocation.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CLAUDE_TOOL_EVENTS,
  HOOK_MATCHER_MAX,
  HOOK_TRIGGER_DISCLAIMER,
  classifyClaudeToolMatcher,
  evaluateClaudeHookTrigger,
  type ClaudeToolEvent,
  type HookTriggerInput,
} from "../src/hook-trigger-preview.ts";
import { scanHooks, toggleHook } from "../src/hooks.ts";
import { homesFromEnv } from "../src/paths.ts";
import { addPack } from "../src/store.ts";
import type { Homes } from "../src/types.ts";

// Formal Rules (derived from PACK-451, PACK-442, and Claude Code hooks reference):
// Rule 1: Only Claude Code hooks whose recorded event is exactly PreToolUse, PostToolUse,
// or PostToolUseFailure and that carry no unsupported conditions (including non-string or
// >512-char matchers, `if`, `once`, or unknown fields) are evaluated; unsupported dialects,
// non-canonical or non-tool events, regex/special-char matchers, ambiguous empty list entries,
// and PreToolUse Bash+Monitor return "not-evaluated" without executing regex or hook code.
// Rule 2: For an evaluable Claude Code tool hook and a non-empty trimmed sample tool name,
// the preview returns "match" iff the sample event equals the recorded event AND either
// the matcher is wildcard ("" or "*") or a trimmed segment of an ASCII [A-Za-z0-9_\- ,|]
// literal/list equals the sample tool name (case-sensitive); otherwise it returns "no-match".
test("bounded check: Claude Code trigger preview rules hold across 77,760 combinations", () => {
  const dialects: Array<{ name: string; rootId: string; sourceKind: "installed" | "library" | "policy"; harnesses: string[]; supported: boolean }> = [
    { name: "claude", rootId: "claude", sourceKind: "installed", harnesses: ["claude"], supported: true },
    { name: "claude+grok", rootId: "claude", sourceKind: "installed", harnesses: ["claude", "grok"], supported: true },
    { name: "library-claude", rootId: "library:pack", sourceKind: "library", harnesses: ["claude", "codex"], supported: true },
    { name: "grok", rootId: "grok", sourceKind: "installed", harnesses: ["grok"], supported: false },
    { name: "grok-policy", rootId: "grok-system", sourceKind: "policy", harnesses: ["grok"], supported: false },
    { name: "antigravity", rootId: "gemini", sourceKind: "installed", harnesses: ["antigravity"], supported: false },
    { name: "codex", rootId: "codex", sourceKind: "installed", harnesses: ["codex"], supported: false },
    { name: "copilot", rootId: "copilot", sourceKind: "installed", harnesses: ["copilot"], supported: false },
    { name: "cursor", rootId: "cursor", sourceKind: "installed", harnesses: ["cursor"], supported: false },
  ];

  const recordedEvents = [
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "SessionStart",
    "posttooluse",
    "post_tool_use",
  ];

  const matchers: Array<{
    value: string;
    expectedKind: "wildcard" | "literal" | "list" | "regex" | "ambiguous" | "unsupported";
    tokens: string[];
  }> = [
    { value: "", expectedKind: "wildcard", tokens: [] },
    { value: "*", expectedKind: "wildcard", tokens: [] },
    { value: "Bash", expectedKind: "literal", tokens: ["Bash"] },
    { value: "code-reviewer", expectedKind: "literal", tokens: ["code-reviewer"] },
    { value: "Edit|Write", expectedKind: "list", tokens: ["Edit", "Write"] },
    { value: "Edit, Write", expectedKind: "list", tokens: ["Edit", "Write"] },
    { value: "Bash|PowerShell", expectedKind: "list", tokens: ["Bash", "PowerShell"] },
    { value: "Bash|Monitor", expectedKind: "list", tokens: ["Bash", "Monitor"] },
    { value: "Edit Write", expectedKind: "literal", tokens: ["Edit Write"] },
    { value: "   ", expectedKind: "ambiguous", tokens: [] },
    { value: "Edit|", expectedKind: "ambiguous", tokens: [] },
    { value: "Edit,,Write", expectedKind: "ambiguous", tokens: [] },
    { value: "mcp__memory__.*", expectedKind: "regex", tokens: [] },
    { value: "^Edit$", expectedKind: "regex", tokens: [] },
    { value: "Edit.*", expectedKind: "regex", tokens: [] },
    { value: "a".repeat(HOOK_MATCHER_MAX + 1), expectedKind: "unsupported", tokens: [] },
  ];

  const tools = ["", "   ", "Edit", "Write", "write", "Read", "Bash", "Monitor", "Edit Write", "mcp__memory__get"];
  const conditionSets: string[][] = [[], ["if: Bash(rm *)"], ["non-string matcher"]];

  let cases = 0;
  for (const dialect of dialects) {
    for (const rawEvent of recordedEvents) {
      for (const sampleEvent of CLAUDE_TOOL_EVENTS) {
        for (const matcher of matchers) {
          for (const tool of tools) {
            for (const unsupportedConditions of conditionSets) {
              cases += 1;
              const hook: HookTriggerInput = {
                rootId: dialect.rootId,
                sourceKind: dialect.sourceKind,
                harnesses: dialect.harnesses,
                event: rawEvent,
                rawEvent,
                matcher: matcher.value,
                ...(unsupportedConditions.length ? { unsupportedConditions } : {}),
              };
              const res = evaluateClaudeHookTrigger(hook, sampleEvent, tool);
              assert.equal(res.disclaimer, HOOK_TRIGGER_DISCLAIMER, `case #${cases}: disclaimer always present`);

              const toolTrimmed = tool.trim();
              const eventSupported = (CLAUDE_TOOL_EVENTS as readonly string[]).includes(rawEvent);

              if (!dialect.supported || !eventSupported) {
                assert.equal(res.status, "not-evaluated", `case #${cases}: unsupported dialect/event must be not-evaluated`);
                continue;
              }

              const matcherNotEvaluated =
                unsupportedConditions.includes("non-string matcher") ||
                matcher.expectedKind === "regex" ||
                matcher.expectedKind === "ambiguous" ||
                matcher.expectedKind === "unsupported";
              const monitorUnderBash =
                rawEvent === "PreToolUse" &&
                sampleEvent === "PreToolUse" &&
                toolTrimmed === "Monitor" &&
                matcher.tokens.includes("Bash") &&
                !matcher.tokens.includes("Monitor");

              if (unsupportedConditions.length > 0 || matcherNotEvaluated || monitorUnderBash) {
                assert.equal(res.status, "not-evaluated", `case #${cases}: conditions/regex/ambiguous/monitor must be not-evaluated`);
                continue;
              }

              if (toolTrimmed === "") {
                assert.equal(res.status, "incomplete", `case #${cases}: empty tool input must be incomplete`);
                continue;
              }

              const eventMatches = rawEvent === sampleEvent;
              const toolMatches =
                matcher.expectedKind === "wildcard" ||
                matcher.tokens.includes(toolTrimmed);
              const expected = eventMatches && toolMatches ? "match" : "no-match";
              assert.equal(
                res.status,
                expected,
                `case #${cases}: (${dialect.name}, ${rawEvent} vs ${sampleEvent}, matcher=${JSON.stringify(matcher.value.slice(0, 20))}, tool=${JSON.stringify(tool)})`,
              );
              if (res.status === "no-match") {
                if (!eventMatches) assert.equal(res.eventCheck.status, "no-match");
                if (!toolMatches) assert.equal(res.matcherCheck.status, "no-match");
              }
            }
          }
        }
      }
    }
  }
  assert.ok(cases >= 16_000, `expected exhaustive grid, ran ${cases} cases`);
});

test("classifyClaudeToolMatcher separates wildcard, literal, list, regex, ambiguous, and oversized matchers", () => {
  assert.deepEqual(classifyClaudeToolMatcher(""), { kind: "wildcard", mode: "empty", tokens: [] });
  assert.deepEqual(classifyClaudeToolMatcher("*"), { kind: "wildcard", mode: "star", tokens: [] });
  assert.deepEqual(classifyClaudeToolMatcher(" Bash "), { kind: "literal", tokens: ["Bash"] });
  assert.deepEqual(classifyClaudeToolMatcher("Edit|Write"), { kind: "list", tokens: ["Edit", "Write"] });
  assert.deepEqual(classifyClaudeToolMatcher("Edit, Write | Read"), { kind: "list", tokens: ["Edit", "Write", "Read"] });
  assert.equal(classifyClaudeToolMatcher("Edit|").kind, "ambiguous");
  assert.equal(classifyClaudeToolMatcher("|Write").kind, "ambiguous");
  assert.equal(classifyClaudeToolMatcher("   ").kind, "ambiguous");
  assert.equal(classifyClaudeToolMatcher("mcp__memory__.*").kind, "regex");
  assert.equal(classifyClaudeToolMatcher("(a+)+$").kind, "regex");
  assert.equal(classifyClaudeToolMatcher("é").kind, "regex");
  assert.equal(classifyClaudeToolMatcher("a".repeat(HOOK_MATCHER_MAX)).kind, "literal");
  assert.equal(classifyClaudeToolMatcher("a".repeat(HOOK_MATCHER_MAX + 1)).kind, "unsupported");
});

function makeDisposableHomes(t: test.TestContext): { root: string; home: string; homes: Homes } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-trigger-preview-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "packdeck");
  const claude = path.join(root, "claude");
  const codex = path.join(root, "codex");
  const gemini = path.join(root, "gemini");
  const grok = path.join(root, "grok");
  for (const dir of [home, claude, codex, gemini, grok]) fs.mkdirSync(dir, { recursive: true });
  return {
    root,
    home,
    homes: homesFromEnv(
      {
        HOME: root,
        PACKDECK_HOME: home,
        PACKDECK_CLAUDE_HOME: claude,
        PACKDECK_CODEX_HOME: codex,
        PACKDECK_GEMINI_HOME: gemini,
        PACKDECK_GROK_HOME: grok,
      },
      root,
    ),
  };
}

test("PostToolUse Edit|Write real-shaped fixture matches Write, rejects PostToolUseFailure and Read, and never executes scripts or writes files", (t) => {
  const { root, home, homes } = makeDisposableHomes(t);
  const marker = path.join(root, "hook-ran.marker");
  const script = path.join(homes.claude, "hooks", "format.mjs");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`, "utf8");

  const settingsPath = path.join(homes.claude, "settings.json");
  const settingsJson = JSON.stringify({
    hooks: {
      PostToolUse: [
        { matcher: "Edit|Write", hooks: [{ type: "command", command: `node ${JSON.stringify(script)}`, timeout: 15 }] },
        { matcher: "mcp__memory__.*", hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] },
        { matcher: ["Edit", "Write"], hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] },
        { matcher: "a".repeat(HOOK_MATCHER_MAX + 1), hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] },
      ],
      PreToolUse: [
        { matcher: "*", hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] },
        { matcher: "Bash", hooks: [{ type: "command", if: "Bash(rm *)", command: `node ${JSON.stringify(script)}` }] },
        { matcher: "Edit", hooks: [{ type: "command", once: true, command: `node ${JSON.stringify(script)}` }] },
        { matcher: "Write", extraGate: true, hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] },
      ],
      post_tool_use: [
        { matcher: "Write", hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] },
      ],
    },
  }, null, 2);
  fs.writeFileSync(settingsPath, settingsJson, "utf8");
  fs.writeFileSync(path.join(homes.gemini, "hooks.json"), JSON.stringify({
    hooks: { PreToolUse: [{ name: "agy-guard", enabled: true, matcher: "run_command", hooks: [{ type: "command", command: "echo ok" }] }] },
  }));

  const hooks = scanHooks(homes, home);
  const editWrite = hooks.find((h) => h.rootId === "claude" && h.rawEvent === "PostToolUse" && h.matcher === "Edit|Write")!;
  assert.ok(editWrite, "found PostToolUse Edit|Write hook");

  // Success Write -> match
  const okWrite = evaluateClaudeHookTrigger(editWrite, "PostToolUse", "Write");
  assert.equal(okWrite.status, "match");
  assert.equal(okWrite.matcherKind, "list");
  assert.deepEqual(okWrite.matcherTokens, ["Edit", "Write"]);
  assert.equal(okWrite.matchedToken, "Write");
  assert.match(okWrite.disclaimer, /does not prove/i);
  assert.ok(okWrite.notes.some((n) => /Grok Build/.test(n)), "notes shared Claude/Grok settings file");

  // Failed Write -> no-match (event mismatch) + managed settings note
  const failedWrite = evaluateClaudeHookTrigger(editWrite, "PostToolUseFailure", "Write");
  assert.equal(failedWrite.status, "no-match");
  assert.equal(failedWrite.eventCheck.status, "no-match");
  assert.equal(failedWrite.matcherCheck.status, "match");
  assert.match(failedWrite.summary, /PostToolUse.*PostToolUseFailure/);
  assert.ok(failedWrite.notes.some((n) => /managed settings/i.test(n)));

  // Another tool (Read) -> no-match (matcher mismatch)
  const readRes = evaluateClaudeHookTrigger(editWrite, "PostToolUse", "Read");
  assert.equal(readRes.status, "no-match");
  assert.equal(readRes.eventCheck.status, "match");
  assert.equal(readRes.matcherCheck.status, "no-match");
  assert.match(readRes.summary, /Read/);

  // Case mismatch -> note explains case sensitivity
  const lowerRes = evaluateClaudeHookTrigger(editWrite, "PostToolUse", "write");
  assert.equal(lowerRes.status, "no-match");
  assert.ok(lowerRes.notes.some((n) => /case-sensitive/i.test(n)));

  // Wildcard
  const star = hooks.find((h) => h.rootId === "claude" && h.rawEvent === "PreToolUse" && h.matcher === "*")!;
  assert.equal(evaluateClaudeHookTrigger(star, "PreToolUse", "AnyTool").status, "match");
  assert.equal(evaluateClaudeHookTrigger(star, "PostToolUse", "AnyTool").status, "no-match");

  // Regex
  const regexHook = hooks.find((h) => h.rootId === "claude" && h.matcher === "mcp__memory__.*")!;
  const regexRes = evaluateClaudeHookTrigger(regexHook, "PostToolUse", "mcp__memory__get");
  assert.equal(regexRes.status, "not-evaluated");
  assert.equal(regexRes.matcherKind, "regex");

  // Non-string matcher must NOT fall back to wildcard match
  const nonString = hooks.find((h) => h.rootId === "claude" && h.unsupportedConditions?.includes("non-string matcher"))!;
  assert.ok(nonString, "scanHooks flagged non-string matcher");
  const nonStringRes = evaluateClaudeHookTrigger(nonString, "PostToolUse", "Write");
  assert.equal(nonStringRes.status, "not-evaluated");
  assert.equal(nonStringRes.matcherDisplay, "(non-string matcher)");

  // Oversized matcher (>512)
  const longMatcher = hooks.find((h) => h.rootId === "claude" && h.unsupportedConditions?.includes(`matcher exceeds ${HOOK_MATCHER_MAX} characters`))!;
  assert.ok(longMatcher, "scanHooks flagged oversized matcher");
  assert.equal(evaluateClaudeHookTrigger(longMatcher, "PostToolUse", "a").status, "not-evaluated");

  // `if`, `once`, and unknown group field
  const ifHook = hooks.find((h) => h.rootId === "claude" && h.unsupportedConditions?.some((c) => c.startsWith("if:")))!;
  assert.ok(ifHook, "scanHooks flagged if condition");
  assert.equal(evaluateClaudeHookTrigger(ifHook, "PreToolUse", "Bash").status, "not-evaluated");
  assert.ok(ifHook.unsupportedConditions!.some((c) => c.includes("Bash(rm *)")));

  const onceHook = hooks.find((h) => h.rootId === "claude" && h.unsupportedConditions?.includes("once condition"))!;
  assert.ok(onceHook, "scanHooks flagged once condition");
  assert.equal(evaluateClaudeHookTrigger(onceHook, "PreToolUse", "Edit").status, "not-evaluated");

  const extraGroup = hooks.find((h) => h.rootId === "claude" && h.unsupportedConditions?.includes('group field "extraGate"'))!;
  assert.ok(extraGroup, "scanHooks flagged unknown group field");
  assert.equal(evaluateClaudeHookTrigger(extraGroup, "PreToolUse", "Write").status, "not-evaluated");

  // Non-canonical rawEvent casing/spelling
  const badEvent = hooks.find((h) => h.rootId === "claude" && h.rawEvent === "post_tool_use")!;
  assert.ok(badEvent);
  const badEventRes = evaluateClaudeHookTrigger(badEvent, "PostToolUse", "Write");
  assert.equal(badEventRes.status, "not-evaluated");
  assert.match(badEventRes.eventCheck.detail, /case-sensitive/);

  // Unsupported dialect (Antigravity)
  const agy = hooks.find((h) => h.rootId === "gemini")!;
  assert.ok(agy);
  assert.equal(evaluateClaudeHookTrigger(agy, "PreToolUse", "run_command").status, "not-evaluated");

  // Stashed hook preserves unsupportedConditions and notes stashed state
  const toggled = toggleHook(home, { homes, allowRoots: [root] }, ifHook.id, false, "claude");
  assert.equal(toggled.changed, true);
  const afterStash = scanHooks(homes, home).find((h) => h.id === ifHook.id)!;
  assert.equal(afterStash.stashed, true);
  assert.ok(afterStash.unsupportedConditions?.some((c) => c.startsWith("if:")));
  const stashedRes = evaluateClaudeHookTrigger(afterStash, "PreToolUse", "Bash");
  assert.equal(stashedRes.status, "not-evaluated");
  assert.ok(stashedRes.notes.some((n) => /stashed/i.test(n)));
  toggleHook(home, { homes, allowRoots: [root] }, ifHook.id, true, "claude");

  // Restore leaves settings.json equal, no marker file, no approvals.json created
  assert.equal(fs.existsSync(marker), false, "preview never ran the hook script");
  assert.equal(fs.existsSync(path.join(home, "approvals.json")), false, "preview never created approvals.json");
  assert.equal(fs.readFileSync(settingsPath, "utf8"), settingsJson, "settings.json unchanged after preview & stash round-trip");
});

test("library hook with refused non-string matcher or if field is flagged not-evaluated instead of wildcard", (t) => {
  const { root, home, homes } = makeDisposableHomes(t);
  const packDir = path.join(root, "sample-pack");
  fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sample-pack", version: "1.0.0" }));
  fs.writeFileSync(path.join(packDir, "scripts", "check.mjs"), "process.stdout.write('{}');\n");
  fs.writeFileSync(
    path.join(packDir, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: ["Edit", "Write"], hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] },
          { matcher: "Write", hooks: [{ type: "command", if: "Write(src/**)", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] },
          { matcher: "Edit|Write", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] },
        ],
      },
    }),
  );

  addPack(home, packDir, []);
  const libHooks = scanHooks(homes, home).filter((h) => h.sourceKind === "library");
  assert.equal(libHooks.length, 3);

  const badMatcher = libHooks.find((h) => h.unsupportedConditions?.includes("non-string matcher"))!;
  assert.ok(badMatcher, "library hook non-string matcher detected");
  assert.equal(evaluateClaudeHookTrigger(badMatcher, "PostToolUse", "Write").status, "not-evaluated");

  const withIf = libHooks.find((h) => h.unsupportedConditions?.some((c) => c.startsWith("if:")))!;
  assert.ok(withIf, "library hook if field detected");
  assert.equal(evaluateClaudeHookTrigger(withIf, "PostToolUse", "Write").status, "not-evaluated");

  const clean = libHooks.find((h) => h.matcher === "Edit|Write" && !h.unsupportedConditions?.length)!;
  assert.ok(clean);
  const res = evaluateClaudeHookTrigger(clean, "PostToolUse", "Write");
  assert.equal(res.status, "match");
  assert.ok(res.notes.some((n) => /not currently approved/i.test(n)));
});

test("PreToolUse Bash matcher flags Monitor tool as not-evaluated while Bash|Monitor matches Monitor", () => {
  const bashOnly: HookTriggerInput = {
    rootId: "claude",
    sourceKind: "installed",
    harnesses: ["claude"],
    event: "PreToolUse",
    rawEvent: "PreToolUse",
    matcher: "Bash",
  };
  const bashAndMonitor: HookTriggerInput = { ...bashOnly, matcher: "Bash|Monitor" };
  assert.equal(evaluateClaudeHookTrigger(bashOnly, "PreToolUse", "Monitor").status, "not-evaluated");
  assert.equal(evaluateClaudeHookTrigger(bashOnly, "PreToolUse", "Bash").status, "match");
  assert.equal(evaluateClaudeHookTrigger(bashOnly, "PostToolUse", "Monitor").status, "no-match");
  assert.equal(evaluateClaudeHookTrigger(bashAndMonitor, "PreToolUse", "Monitor").status, "match");
});
