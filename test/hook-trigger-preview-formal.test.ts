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
  type HookTriggerInput,
} from "../src/hook-trigger-preview.ts";
import { agentName } from "../src/harness-registry.ts";
import { loadStashedHooks, scanHooks, toggleHook } from "../src/hooks.ts";
import { homesFromEnv } from "../src/paths.ts";
import { addPack } from "../src/store.ts";
import type { Homes } from "../src/types.ts";
import { DEEPEST } from "../src/yaml-block.ts";

// Formal Rules (derived from PACK-451, PACK-442, and Claude Code hooks reference):
// Rule 1: Only Claude Code hooks whose recorded event is exactly PreToolUse, PostToolUse,
// or PostToolUseFailure are evaluated; unsupported dialects and non-canonical or non-tool
// events return "not-evaluated". Non-narrowing unsupported conditions (non-string or >512-char
// matcher, unknown handler/group fields, non-standard handler types) return "not-evaluated".
// Narrowing conditions (if, once) still allow "no-match" when the event differs or the matcher
// definitely fails, and return "not-evaluated" when nothing failed. Regex/ambiguous matchers
// and PreToolUse Bash+Monitor return "not-evaluated" unless the recorded event already differs
// (with only narrowing conditions).
// Rule 2: For an evaluable Claude Code tool hook and a non-empty trimmed sample tool name,
// the preview returns "match" iff the sample event equals the recorded event AND either
// the matcher is wildcard ("" or "*") or a trimmed segment of an ASCII [A-Za-z0-9_\- ,|]
// literal/list equals the sample tool name (case-sensitive); otherwise it returns "no-match".
test("bounded check: Claude Code trigger preview rules hold across 144,000 combinations", () => {
  const dialects: Array<{ name: string; rootId: string; sourceKind: "installed" | "library" | "policy"; harnesses: string[]; supported: boolean }> = [
    { name: "claude", rootId: "claude", sourceKind: "installed", harnesses: ["claude"], supported: true },
    { name: "claude+grok", rootId: "claude", sourceKind: "installed", harnesses: ["claude", "grok"], supported: true },
    { name: "library-claude", rootId: "library:pack", sourceKind: "library", harnesses: ["claude", "codex"], supported: true },
    { name: "agents-shared", rootId: "agents", sourceKind: "installed", harnesses: ["claude", "codex", "antigravity"], supported: false },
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
  const conditionSets: Array<{ list: string[]; onlyNarrowing: boolean }> = [
    { list: [], onlyNarrowing: true },
    { list: ["if: Bash(rm *)"], onlyNarrowing: true },
    { list: ["once condition"], onlyNarrowing: true },
    { list: ["non-string matcher"], onlyNarrowing: false },
    { list: ['group field "extraGate"'], onlyNarrowing: false },
  ];

  let cases = 0;
  for (const dialect of dialects) {
    for (const rawEvent of recordedEvents) {
      for (const sampleEvent of CLAUDE_TOOL_EVENTS) {
        for (const matcher of matchers) {
          for (const tool of tools) {
            for (const cond of conditionSets) {
              cases += 1;
              const hook: HookTriggerInput = {
                rootId: dialect.rootId,
                sourceKind: dialect.sourceKind,
                harnesses: dialect.harnesses,
                event: rawEvent,
                rawEvent,
                matcher: matcher.value,
                ...(cond.list.length ? { unsupportedConditions: cond.list } : {}),
              };
              const res = evaluateClaudeHookTrigger(hook, sampleEvent, tool);
              assert.equal(res.disclaimer, HOOK_TRIGGER_DISCLAIMER, `case #${cases}: disclaimer always present`);

              const toolTrimmed = tool.trim();
              const eventSupported = (CLAUDE_TOOL_EVENTS as readonly string[]).includes(rawEvent);

              if (!dialect.supported) {
                assert.equal(res.status, "not-evaluated", `case #${cases}: unsupported dialect must be not-evaluated`);
                assert.equal(res.conditionsCheck, null, `case #${cases}: unsupported dialect must not show Claude conditionsCheck`);
                if (dialect.rootId === "agents") {
                  assert.doesNotMatch(res.summary, /^claude hooks are not evaluated/i, `case #${cases}: agents root must not say claude`);
                }
                continue;
              }
              if (!eventSupported) {
                assert.equal(res.status, "not-evaluated", `case #${cases}: unsupported event must be not-evaluated`);
                continue;
              }

              const eventMatches = rawEvent === sampleEvent;
              const hasNonString = cond.list.includes("non-string matcher");
              const matcherNotEvaluated =
                hasNonString ||
                matcher.expectedKind === "regex" ||
                matcher.expectedKind === "ambiguous" ||
                matcher.expectedKind === "unsupported";
              const monitorUnderBash =
                rawEvent === "PreToolUse" &&
                sampleEvent === "PreToolUse" &&
                toolTrimmed === "Monitor" &&
                !hasNonString &&
                matcher.tokens.includes("Bash") &&
                !matcher.tokens.includes("Monitor");
              const matcherEvaluable = !matcherNotEvaluated && !monitorUnderBash;
              const matcherFails =
                matcherEvaluable &&
                toolTrimmed !== "" &&
                matcher.expectedKind !== "wildcard" &&
                !matcher.tokens.includes(toolTrimmed);

              const definiteEventMismatch = !eventMatches && cond.onlyNarrowing && (toolTrimmed !== "" || matcherNotEvaluated);
              const definiteMatcherMismatch = matcherFails && cond.onlyNarrowing;

              let expected: "match" | "no-match" | "not-evaluated" | "incomplete";
              if (definiteEventMismatch || definiteMatcherMismatch) {
                expected = "no-match";
              } else if (cond.list.length > 0 || matcherNotEvaluated || monitorUnderBash) {
                expected = "not-evaluated";
              } else if (toolTrimmed === "") {
                expected = "incomplete";
              } else {
                const toolMatches = matcher.expectedKind === "wildcard" || matcher.tokens.includes(toolTrimmed);
                expected = eventMatches && toolMatches ? "match" : "no-match";
              }

              assert.equal(
                res.status,
                expected,
                `case #${cases}: (${dialect.name}, ${rawEvent} vs ${sampleEvent}, matcher=${JSON.stringify(matcher.value.slice(0, 20))}, tool=${JSON.stringify(tool)}, cond=${JSON.stringify(cond.list)})`,
              );
              if (res.status === "no-match") {
                if (!eventMatches) assert.equal(res.eventCheck.status, "no-match");
                if (matcherFails) assert.equal(res.matcherCheck.status, "no-match");
              }
            }
          }
        }
      }
    }
  }
  assert.equal(cases, 144_000);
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
  const agents = path.join(root, "agents");
  for (const dir of [home, claude, codex, gemini, grok, agents]) fs.mkdirSync(dir, { recursive: true });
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
        PACKDECK_AGENTS_HOME: agents,
      },
      root,
    ),
  };
}

test("PostToolUse Edit|Write fixture, documented fields, dialect isolation, and stash round-trip without side effects", (t) => {
  const { root, home, homes } = makeDisposableHomes(t);
  const marker = path.join(root, "hook-ran.marker");
  const script = path.join(homes.claude, "hooks", "format.mjs");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`, "utf8");

  const settingsPath = path.join(homes.claude, "settings.json");
  const settingsJson = JSON.stringify({
    hooks: {
      PostToolUse: [
        { matcher: "Edit|Write", hooks: [{ type: "command", onFailure: "block", command: `node ${JSON.stringify(script)}`, timeout: 15 }] },
        { matcher: "mcp__memory__.*", hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] },
        { matcher: ["Edit", "Write"], hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] },
        { matcher: "a".repeat(HOOK_MATCHER_MAX + 1), hooks: [{ type: "command", command: `node ${JSON.stringify(script)}` }] },
        { matcher: "Bash", hooks: [{ type: "agent", prompt: "Inspect command safety." }] },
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
  fs.writeFileSync(path.join(root, "agents", "hooks.json"), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "Bash", customField: true, hooks: [{ type: "command", command: "echo shared" }] }] },
  }));

  const hooks = scanHooks(homes, home);
  const editWrite = hooks.find((h) => h.rootId === "claude" && h.rawEvent === "PostToolUse" && h.matcher === "Edit|Write")!;
  assert.ok(editWrite, "found PostToolUse Edit|Write hook with onFailure: block");
  assert.equal(editWrite.unsupportedConditions, undefined, "documented onFailure field must not flag hook");

  // Success Write -> match
  const okWrite = evaluateClaudeHookTrigger(editWrite, "PostToolUse", "Write");
  assert.equal(okWrite.status, "match");
  assert.equal(okWrite.matcherKind, "list");
  assert.deepEqual(okWrite.matcherTokens, ["Edit", "Write"]);
  assert.match(okWrite.disclaimer, /does not prove/i);
  assert.ok(okWrite.notes.some((n) => n.includes(agentName("grok"))), "notes shared Claude/Grok settings file");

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

  // Documented type: "agent" and settings-file `once: true` evaluate normally
  const agentHook = hooks.find((h) => h.rootId === "claude" && h.rawEvent === "PostToolUse" && h.matcher === "Bash")!;
  assert.ok(agentHook, "found agent hook");
  assert.equal(agentHook.unsupportedConditions, undefined, 'documented type "agent" must not flag hook');
  assert.equal(evaluateClaudeHookTrigger(agentHook, "PostToolUse", "Bash").status, "match");

  const onceInSettings = hooks.find((h) => h.rootId === "claude" && h.rawEvent === "PreToolUse" && h.matcher === "Edit")!;
  assert.ok(onceInSettings);
  assert.equal(onceInSettings.unsupportedConditions, undefined, "once in settings.json is ignored by Claude Code");
  assert.equal(evaluateClaudeHookTrigger(onceInSettings, "PreToolUse", "Edit").status, "match");

  // Wildcard
  const star = hooks.find((h) => h.rootId === "claude" && h.rawEvent === "PreToolUse" && h.matcher === "*")!;
  assert.equal(evaluateClaudeHookTrigger(star, "PreToolUse", "AnyTool").status, "match");
  assert.equal(evaluateClaudeHookTrigger(star, "PostToolUse", "AnyTool").status, "no-match");

  // Regex: not-evaluated when event matches, no-match when event differs
  const regexHook = hooks.find((h) => h.rootId === "claude" && h.matcher === "mcp__memory__.*")!;
  const regexMatchEvent = evaluateClaudeHookTrigger(regexHook, "PostToolUse", "mcp__memory__get");
  assert.equal(regexMatchEvent.status, "not-evaluated");
  assert.equal(regexMatchEvent.matcherKind, "regex");
  const regexDiffEvent = evaluateClaudeHookTrigger(regexHook, "PostToolUseFailure", "mcp__memory__get");
  assert.equal(regexDiffEvent.status, "no-match");
  assert.equal(regexDiffEvent.matcherCheck.status, "not-evaluated");

  // Non-string matcher must NOT fall back to wildcard match
  const nonString = hooks.find((h) => h.rootId === "claude" && h.unsupportedConditions?.includes("non-string matcher"))!;
  assert.ok(nonString, "scanHooks flagged non-string matcher");
  assert.equal(evaluateClaudeHookTrigger(nonString, "PostToolUse", "Write").status, "not-evaluated");
  assert.equal(evaluateClaudeHookTrigger(nonString, "PostToolUse", "Write").matcherDisplay, "(non-string matcher)");

  // Oversized matcher (>512)
  const longMatcher = hooks.find((h) => h.rootId === "claude" && h.unsupportedConditions?.includes(`matcher exceeds ${HOOK_MATCHER_MAX} characters`))!;
  assert.ok(longMatcher, "scanHooks flagged oversized matcher");
  assert.equal(evaluateClaudeHookTrigger(longMatcher, "PostToolUse", "a").status, "not-evaluated");

  // `if` narrows: not-evaluated when event+matcher match, no-match when matcher fails
  const ifHook = hooks.find((h) => h.rootId === "claude" && h.unsupportedConditions?.some((c) => c.startsWith("if:")))!;
  assert.ok(ifHook, "scanHooks flagged if condition");
  assert.equal(evaluateClaudeHookTrigger(ifHook, "PreToolUse", "Bash").status, "not-evaluated");
  assert.equal(evaluateClaudeHookTrigger(ifHook, "PreToolUse", "Read").status, "no-match");
  assert.ok(ifHook.unsupportedConditions!.some((c) => c.includes("Bash(rm *)")));

  // Unknown group field -> not-evaluated even when event differs
  const extraGroup = hooks.find((h) => h.rootId === "claude" && h.unsupportedConditions?.includes('group field "extraGate"'))!;
  assert.ok(extraGroup, "scanHooks flagged unknown group field");
  assert.equal(evaluateClaudeHookTrigger(extraGroup, "PostToolUse", "Write").status, "not-evaluated");

  // Non-canonical rawEvent casing/spelling
  const badEvent = hooks.find((h) => h.rootId === "claude" && h.rawEvent === "post_tool_use")!;
  assert.ok(badEvent);
  const badEventRes = evaluateClaudeHookTrigger(badEvent, "PostToolUse", "Write");
  assert.equal(badEventRes.status, "not-evaluated");
  assert.match(badEventRes.eventCheck.detail, /case-sensitive/);

  // Unsupported dialects (Antigravity and shared ~/.agents) must not collect Claude conditions or contradict themselves
  const agy = hooks.find((h) => h.rootId === "gemini")!;
  assert.ok(agy);
  assert.equal(agy.unsupportedConditions, undefined, "non-Claude hooks must not collect Claude field conditions");
  const agyRes = evaluateClaudeHookTrigger(agy, "PreToolUse", "run_command");
  assert.equal(agyRes.status, "not-evaluated");
  assert.equal(agyRes.conditionsCheck, null);

  const sharedAgents = hooks.find((h) => h.rootId === "agents")!;
  assert.ok(sharedAgents);
  assert.equal(sharedAgents.unsupportedConditions, undefined, "shared ~/.agents hooks must not collect Claude field conditions");
  const sharedRes = evaluateClaudeHookTrigger(sharedAgents, "PreToolUse", "Bash");
  assert.equal(sharedRes.status, "not-evaluated");
  assert.equal(sharedRes.conditionsCheck, null);
  assert.match(sharedRes.dialect.label, /Shared agents/);
  assert.doesNotMatch(sharedRes.summary, /^claude hooks/i);

  // Stash persists only group-level facts (groupConditions), never derived handler conditions
  const toggled = toggleHook(home, { homes, allowRoots: [root] }, ifHook.id, false, "claude");
  assert.equal(toggled.changed, true);
  const stashEntry = loadStashedHooks(home).find((item) => item.id === ifHook.id)!;
  assert.equal(stashEntry.hookSnapshot.groupConditions, undefined, "handler-only `if` must not be persisted as derived condition");
  const afterStash = scanHooks(homes, home).find((h) => h.id === ifHook.id)!;
  assert.equal(afterStash.stashed, true);
  assert.ok(afterStash.unsupportedConditions?.some((c) => c.startsWith("if:")), "if condition re-derived from entryJson");
  assert.equal(evaluateClaudeHookTrigger(afterStash, "PreToolUse", "Bash").status, "not-evaluated");
  assert.ok(evaluateClaudeHookTrigger(afterStash, "PreToolUse", "Bash").notes.some((n) => /stashed/i.test(n)));
  toggleHook(home, { homes, allowRoots: [root] }, ifHook.id, true, "claude");

  toggleHook(home, { homes, allowRoots: [root] }, extraGroup.id, false, "claude");
  const groupStash = loadStashedHooks(home).find((item) => item.id === extraGroup.id)!;
  assert.deepEqual(groupStash.hookSnapshot.groupConditions, ['group field "extraGate"']);
  const groupAfterStash = scanHooks(homes, home).find((h) => h.id === extraGroup.id)!;
  assert.ok(groupAfterStash.unsupportedConditions?.includes('group field "extraGate"'));
  toggleHook(home, { homes, allowRoots: [root] }, extraGroup.id, true, "claude");

  assert.equal(fs.existsSync(marker), false, "preview never ran the hook script");
  assert.equal(fs.existsSync(path.join(home, "approvals.json")), false, "preview never created approvals.json");
  assert.equal(fs.readFileSync(settingsPath, "utf8"), settingsJson, "settings.json unchanged after preview & stash round-trip");
});

test("library hook matcherIssue catches non-string matcher even when nested too deep, plus if and once conditions", (t) => {
  const { root, home, homes } = makeDisposableHomes(t);
  const packDir = path.join(root, "sample-pack");
  fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sample-pack", version: "1.0.0" }));
  fs.writeFileSync(path.join(packDir, "scripts", "check.mjs"), "process.stdout.write('{}');\n");
  let deep: unknown = "leaf";
  for (let i = 0; i < DEEPEST + 2; i += 1) deep = { child: deep };
  fs.writeFileSync(
    path.join(packDir, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: ["Edit", "Write"], hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"', deep }] },
          { matcher: "Write", hooks: [{ type: "command", if: "Write(src/**)", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] },
          { matcher: "Write", hooks: [{ type: "command", once: true, command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] },
          { matcher: "Edit|Write", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] },
        ],
      },
    }),
  );

  addPack(home, packDir, []);
  const libHooks = scanHooks(homes, home).filter((h) => h.sourceKind === "library");
  assert.equal(libHooks.length, 4);

  const nestedBadMatcher = libHooks.find((h) => h.refused?.includes("nests lists or maps"))!;
  assert.ok(nestedBadMatcher, "nested library hook found");
  assert.ok(nestedBadMatcher.unsupportedConditions?.includes("non-string matcher"), "matcherIssue preserved despite nested refusal");
  assert.equal(evaluateClaudeHookTrigger(nestedBadMatcher, "PostToolUse", "Write").status, "not-evaluated");

  const withIf = libHooks.find((h) => h.unsupportedConditions?.some((c) => c.startsWith("if:")))!;
  assert.ok(withIf, "library hook if field detected");
  assert.equal(evaluateClaudeHookTrigger(withIf, "PostToolUse", "Write").status, "not-evaluated");
  assert.equal(evaluateClaudeHookTrigger(withIf, "PostToolUse", "Read").status, "no-match");

  const withOnce = libHooks.find((h) => h.unsupportedConditions?.includes("once condition"))!;
  assert.ok(withOnce, "library hook once field detected");
  assert.equal(evaluateClaudeHookTrigger(withOnce, "PostToolUse", "Write").status, "not-evaluated");
  assert.equal(evaluateClaudeHookTrigger(withOnce, "PostToolUse", "Read").status, "no-match");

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
