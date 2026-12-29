// Intent: a fixed bug - switching off a hook in Grok Build's own hooks folder or config wrote PascalCase or
// config.toml lines to ~/.grok/disabled-hooks that Grok Build 2.0.15 ignored, and global/settings collided with
// ~/.claude/settings.json. Switching off any set of hooks in ~/.grok/hooks/*.json or ~/.grok/config.toml must stop Grok
// Build from loading exactly those hooks without affecting siblings or colliding files, switching any set back on must
// bring back exactly those hooks and no other, ~/.grok/managed_config.toml must never be rewritten, saved guardrails
// must remain reachable, comments above neighboring TOML tables and sibling non-command handlers must stay intact, and
// any edit that would shift or collide with an existing ~/.grok/disabled-hooks entry must be refused with no file changed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parse as parseToml } from "smol-toml";
import { scanRootItems } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { hookGuardrails, previewHookGuardrails, removeHookGuardrail, verifyHookGuardrails } from "../src/hook-runner.ts";
import { homesFromEnv } from "../src/paths.ts";
import { commandHome } from "./command-home.ts";

// Grok Build 2.0.15 documented & empirically verified event list:
// [canonical snake_case name, group-numbering bucket, accepted spellings].
const DOCUMENTED_GROK_EVENTS: ReadonlyArray<readonly [canonical: string, bucket: string, spellings: readonly string[]]> = [
  ["session_start", "session_start", ["session_start", "SessionStart", "sessionStart"]],
  ["user_prompt_submit", "user_prompt_submit", ["user_prompt_submit", "UserPromptSubmit", "beforeSubmitPrompt"]],
  ["pre_tool_use", "pre_tool_use", ["pre_tool_use", "PreToolUse", "preToolUse", "beforeShellExecution", "beforeMCPExecution", "beforeReadFile"]],
  ["post_tool_use", "post_tool_use", ["post_tool_use", "PostToolUse", "postToolUse", "afterShellExecution", "afterMCPExecution", "afterFileEdit", "afterAgentResponse", "afterAgentThought"]],
  ["post_tool_use_failure", "post_tool_use_failure", ["post_tool_use_failure", "PostToolUseFailure", "postToolUseFailure"]],
  ["stop", "stop", ["stop", "Stop"]],
  ["stop_failure", "stop_failure", ["stop_failure", "StopFailure", "stopFailure"]],
  ["stop_cancelled", "stop_cancelled", ["stop_cancelled", "StopCancelled", "stopCancelled"]],
  ["notification", "notification", ["notification", "Notification"]],
  ["permission_denied", "permission_denied", ["permission_denied", "PermissionDenied", "permissionDenied"]],
  ["subagent_start", "subagent_start", ["subagent_start", "SubagentStart", "subagentStart"]],
  ["subagent_stop", "subagent_stop", ["subagent_stop", "SubagentStop", "subagentStop"]],
  ["subagent_stop", "subagent_end", ["subagent_end", "SubagentEnd", "subagentEnd"]],
  ["pre_compact", "pre_compact", ["pre_compact", "PreCompact", "preCompact"]],
  ["post_compact", "post_compact", ["post_compact", "PostCompact", "postCompact"]],
  ["session_end", "session_end", ["session_end", "SessionEnd", "sessionEnd"]],
];

function oracleEventSpec(rawEvent: string): { canonical: string; bucket: string } | null {
  for (const [canonical, bucket, spellings] of DOCUMENTED_GROK_EVENTS) {
    if (spellings.includes(rawEvent)) return { canonical, bucket };
  }
  return null;
}

interface GrokLoadedHook {
  source: string;
  event: string;
  matcher: string;
  command: string;
}

// Independent oracle derived from Grok Build 2.0.15's documented and empirically verified loader: parses JSON with
// JSON.parse and TOML with smol-toml (never calling src/toml-edit.ts, src/dedupe.ts, or src/hooks.ts), numbers groups
// per canonical bucket in file key order, and applies ~/.grok/disabled-hooks using exact canonical names across
// global/<stem>:, user:, requirements/user:, managed:, and colliding Claude Code / Cursor compat files.
function independentGrokLoad(home: string): GrokLoadedHook[] {
  const grokDir = path.join(home, ".grok");
  const disabledFile = path.join(grokDir, "disabled-hooks");
  const disabled = new Set<string>();
  if (fs.existsSync(disabledFile) && fs.lstatSync(disabledFile).isFile()) {
    for (const line of fs.readFileSync(disabledFile, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) disabled.add(trimmed);
    }
  }
  const out: GrokLoadedHook[] = [];

  const collectFromHooksMap = (hooksObj: Record<string, unknown>, sourceLabel: string, disabledPrefix: string): void => {
    const groupCounts = new Map<string, number>();
    for (const [rawEvent, groups] of Object.entries(hooksObj)) {
      if (!Array.isArray(groups)) continue;
      const spec = oracleEventSpec(rawEvent);
      if (!spec) continue;
      for (const group of groups) {
        if (!group || typeof group !== "object" || Array.isArray(group)) continue;
        const g = group as { matcher?: unknown; hooks?: unknown };
        if (!Array.isArray(g.hooks)) continue;
        const gi = groupCounts.get(spec.bucket) ?? 0;
        groupCounts.set(spec.bucket, gi + 1);
        const matcher = typeof g.matcher === "string" ? g.matcher : "";
        for (let hi = 0; hi < g.hooks.length; hi += 1) {
          const item = g.hooks[hi];
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const cmd = (item as { command?: unknown; url?: unknown }).command ?? (item as { url?: unknown }).url;
          if (typeof cmd !== "string" || cmd === "") continue;
          const key = `${disabledPrefix}:${spec.canonical}[${gi}].hooks[${hi}]`;
          if (disabled.has(key)) continue;
          out.push({ source: sourceLabel, event: spec.canonical, matcher, command: cmd });
        }
      }
    }
  };

  const readJsonFile = (file: string, sourceLabel: string, stem: string): void => {
    if (!fs.existsSync(file)) return;
    const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks?: Record<string, unknown> };
    if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) return;
    collectFromHooksMap(doc.hooks, sourceLabel, `global/${stem}`);
  };

  const readTomlFile = (file: string, sourceLabel: string, disabledPrefix: string): void => {
    if (!fs.existsSync(file)) return;
    const raw = fs.readFileSync(file, "utf8");
    const parsed = raw.trim() ? (parseToml(raw) as Record<string, unknown>) : {};
    const hooksObj = parsed.hooks;
    if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj)) return;
    collectFromHooksMap(hooksObj as Record<string, unknown>, sourceLabel, disabledPrefix);
  };

  readTomlFile(path.join(grokDir, "config.toml"), "config.toml", "user");
  readTomlFile(path.join(grokDir, "requirements.toml"), "requirements.toml", "requirements/user");
  readTomlFile(path.join(grokDir, "managed_config.toml"), "managed_config.toml", "managed");

  const hooksDir = path.join(grokDir, "hooks");
  if (fs.existsSync(hooksDir)) {
    for (const name of fs.readdirSync(hooksDir).sort()) {
      if (!name.endsWith(".json")) continue;
      readJsonFile(path.join(hooksDir, name), `grok:${name}`, name.slice(0, -5));
    }
  }
  readJsonFile(path.join(home, ".claude", "settings.json"), "claude:settings.json", "settings");
  readJsonFile(path.join(home, ".claude", "settings.local.json"), "claude:settings.local.json", "settings.local");
  readJsonFile(path.join(home, ".cursor", "hooks.json"), "cursor:hooks.json", "hooks");

  return out;
}

const sortLoaded = (items: GrokLoadedHook[]) =>
  [...items].sort((a, b) => `${a.source}|${a.event}|${a.matcher}|${a.command}`.localeCompare(`${b.source}|${b.event}|${b.matcher}|${b.command}`));

function openFixture(t: TestContext, prefix: string) {
  const ctx = commandHome(t, prefix);
  process.env.PACKDECK_GROK_SYSTEM_DIR = path.join(ctx.home, "etc-grok");
  const homes = homesFromEnv(process.env, ctx.home);
  for (const dir of [homes.grok, homes.claude, homes.cursor!]) fs.mkdirSync(dir, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [ctx.home], registerWithCli: false });
  return { ...ctx, homes, engine };
}

test("bounded check: every subset of hooks in a mixed-spelling Grok JSON file switches off and back on without touching siblings", (t) => {
  const { home, write, engine } = openFixture(t, "packdeck-grok-json-formal-");
  const file = path.join(home, ".grok", "hooks", "mixed.json");
  const original = `${JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Shell", hooks: [{ type: "command", command: "echo a" }, { type: "command", command: "echo b" }] },
        { matcher: "Read", hooks: [{ type: "command", command: "echo c" }] },
      ],
      beforeShellExecution: [
        { matcher: "Write", hooks: [{ type: "command", command: "echo d" }] },
      ],
    },
  }, null, 2)}\n`;
  write(".grok/hooks/mixed.json", original);
  const all = engine.hooks({ harness: "grok" });
  assert.equal(all.length, 4);
  const byCmd = new Map(all.map((h) => [h.command!, h.id]));
  const cmds = ["echo a", "echo b", "echo c", "echo d"];
  const baseline = sortLoaded(independentGrokLoad(home));
  assert.equal(baseline.length, 4);

  // Every non-empty subset (15 subsets) switched off in batch (forward and reverse), partial re-enable, and exact restore.
  for (let mask = 1; mask < 16; mask += 1) {
    const offCmds = cmds.filter((_, idx) => (mask & (1 << idx)) !== 0);
    const offIds = offCmds.map((cmd) => byCmd.get(cmd)!);
    for (const order of [offIds, [...offIds].reverse()]) {
      engine.switchNamedHooks(order, false, "grok");
      assert.equal(fs.existsSync(path.join(home, ".grok", "disabled-hooks")), false);
      const expectedAfterOff = baseline.filter((item) => !offCmds.includes(item.command));
      assert.deepEqual(sortLoaded(independentGrokLoad(home)), expectedAfterOff, `mask=${mask} off`);

      const stillOff = new Set(offCmds);
      for (const cmd of offCmds) {
        engine.toggleHook(byCmd.get(cmd)!, true, "grok");
        stillOff.delete(cmd);
        const expected = baseline.filter((item) => !stillOff.has(item.command));
        assert.deepEqual(sortLoaded(independentGrokLoad(home)), expected, `mask=${mask} on ${cmd}`);
      }
      assert.deepEqual(sortLoaded(independentGrokLoad(home)), baseline, `mask=${mask} full`);
      if (order === offIds && offIds.length === 1) assert.equal(fs.readFileSync(file, "utf8"), original);
    }

    engine.switchNamedHooks(offIds, false, "grok");
    engine.switchNamedHooks(offIds, true, "grok");
    assert.equal(fs.readFileSync(file, "utf8"), original, `mask=${mask} LIFO exact bytes`);
  }

  // Hand-edit preservation: stash a and d, add unrelated JSON field, restore d then a.
  engine.toggleHook(byCmd.get("echo a")!, false, "grok");
  engine.toggleHook(byCmd.get("echo d")!, false, "grok");
  const edited = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  edited.customNote = "keep";
  fs.writeFileSync(file, `${JSON.stringify(edited, null, 2)}\n`);
  engine.toggleHook(byCmd.get("echo d")!, true, "grok");
  assert.deepEqual(sortLoaded(independentGrokLoad(home)), baseline.filter((item) => item.command !== "echo a"));
  engine.toggleHook(byCmd.get("echo a")!, true, "grok");
  assert.deepEqual(sortLoaded(independentGrokLoad(home)), baseline);
  assert.equal((JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>).customNote, "keep");

  // Duplicate identical commands keep distinct ids across stash/unstash via reservedIds.
  write(".grok/hooks/dups.json", `${JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo dup" }, { type: "command", command: "echo dup" }] }] },
  }, null, 2)}\n`);
  const dupHooks = engine.hooks({ harness: "grok" }).filter((h) => h.command === "echo dup");
  assert.equal(dupHooks.length, 2);
  assert.notEqual(dupHooks[0].id, dupHooks[1].id);
  engine.toggleHook(dupHooks[0].id, false, "grok");
  const afterDupStash = engine.hooks({ harness: "grok" }).filter((h) => h.command === "echo dup");
  assert.equal(afterDupStash.length, 2);
  assert.notEqual(afterDupStash[0].id, afterDupStash[1].id);
  assert.equal(afterDupStash.filter((h) => h.stashed).length, 1);
  engine.toggleHook(dupHooks[0].id, true, "grok");
  assert.equal(engine.hooks({ harness: "grok" }).filter((h) => h.command === "echo dup" && !h.stashed).length, 2);
});

test("bounded check: every subset across all Grok config.toml hook shapes switches off and back on, preserves next-table comments and hand-edits, and stays valid TOML", (t) => {
  const tailComment = '# UI settings\n[ui]\ntheme = "dark"\n';
  const layouts: Array<{ name: string; toml: string; cmds: string[] }> = [
    {
      name: "multi-entry inline array (single-line)",
      toml: [
        'model = "grok-4.6"',
        "",
        "[[hooks.PreToolUse]]",
        'matcher = "Shell"',
        'hooks = [{ type = "command", command = "echo a" }, { type = "command", command = "echo b" }, { type = "command", command = "echo c" }]',
        "",
        tailComment.trimEnd(),
        "",
      ].join("\n"),
      cmds: ["echo a", "echo b", "echo c"],
    },
    {
      name: "multi-entry inline array (multiline with comments)",
      toml: [
        "# Top comment",
        'model = "grok-4.6"',
        "",
        "[[hooks.PreToolUse]]",
        'matcher = "Shell"',
        "hooks = [",
        "  # Keep this comment",
        '  { type = "command", command = "echo a" }, # inline note',
        '  { type = "command", command = "echo b" },',
        '  { type = "command", command = "echo c" },',
        "]",
        "",
        tailComment.trimEnd(),
        "",
      ].join("\n"),
      cmds: ["echo a", "echo b", "echo c"],
    },
    {
      name: "nested [[hooks.<Event>.hooks]] across two matcher groups",
      toml: [
        'model = "grok-4.6"',
        "",
        "[[hooks.PostToolUse]]",
        'matcher = "Shell"',
        "",
        "[[hooks.PostToolUse.hooks]]",
        'type = "command"',
        'command = "echo a"',
        "",
        "[[hooks.PostToolUse.hooks]]",
        'type = "command"',
        'command = "echo b"',
        "",
        "[[hooks.PostToolUse]]",
        'matcher = "Read"',
        "",
        "[[hooks.PostToolUse.hooks]]",
        'type = "command"',
        'command = "echo c"',
        "",
        tailComment.trimEnd(),
        "",
      ].join("\n"),
      cmds: ["echo a", "echo b", "echo c"],
    },
    {
      name: "[hooks] table array across two matcher groups",
      toml: [
        'model = "grok-4.6"',
        "",
        "[hooks]",
        'pre_tool_use = [{ matcher = "Shell", hooks = [{ type = "command", command = "echo a" }, { type = "command", command = "echo b" }] }, { matcher = "Read", hooks = [{ type = "command", command = "echo c" }] }]',
        "",
        tailComment.trimEnd(),
        "",
      ].join("\n"),
      cmds: ["echo a", "echo b", "echo c"],
    },
    {
      name: "top-level dotted hooks.<event> = [...]",
      toml: [
        'model = "grok-4.6"',
        'hooks.pre_tool_use = [{ matcher = "Shell", hooks = [{ type = "command", command = "echo a" }, { type = "command", command = "echo b" }] }]',
        'hooks.post_tool_use = [{ matcher = "Read", hooks = [{ type = "command", command = "echo c" }] }]',
        "",
        tailComment.trimEnd(),
        "",
      ].join("\n"),
      cmds: ["echo a", "echo b", "echo c"],
    },
  ];

  for (const layout of layouts) {
    const { home, write, engine } = openFixture(t, "packdeck-grok-toml-formal-");
    const file = path.join(home, ".grok", "config.toml");
    write(".grok/config.toml", layout.toml);
    const baseline = sortLoaded(independentGrokLoad(home));
    assert.equal(baseline.length, layout.cmds.length, layout.name);
    const byCmd = new Map(engine.hooks({ harness: "grok" }).map((h) => [h.command!, h.id]));
    assert.equal(byCmd.size, layout.cmds.length, layout.name);

    // Exhaustive over all 7 non-empty subsets.
    for (let mask = 1; mask < 8; mask += 1) {
      const offCmds = layout.cmds.filter((_, idx) => (mask & (1 << idx)) !== 0);
      const offIds = offCmds.map((cmd) => byCmd.get(cmd)!);

      engine.switchNamedHooks(offIds, false, "grok");
      assert.equal(fs.existsSync(path.join(home, ".grok", "disabled-hooks")), false, layout.name);
      const textOff = fs.readFileSync(file, "utf8");
      // Comments above the following table must stay directly above [ui] even when every hook is removed.
      assert.ok(textOff.includes(tailComment.trimEnd()), `${layout.name} mask=${mask} kept # UI settings above [ui]`);
      const parsedOff = parseToml(textOff) as Record<string, unknown>;
      assert.equal(parsedOff.model, "grok-4.6", `${layout.name} mask=${mask}`);
      assert.deepEqual(
        sortLoaded(independentGrokLoad(home)),
        baseline.filter((item) => !offCmds.includes(item.command)),
        `${layout.name} mask=${mask} off`,
      );
      if (mask === 1) {
        const src = engine.readHook(offIds[0]);
        assert.ok(src.content.includes(offCmds[0]), `${layout.name} stashed source includes command`);
        assert.ok(parseToml(src.content), `${layout.name} stashed source is valid TOML`);
      }

      engine.switchNamedHooks(offIds, true, "grok");
      assert.equal(fs.readFileSync(file, "utf8"), layout.toml, `${layout.name} mask=${mask} exact bytes`);
      assert.deepEqual(sortLoaded(independentGrokLoad(home)), baseline, `${layout.name} mask=${mask} restored`);

      // Hand-edit BOTH top-level key and the comment above [ui], then restore one at a time.
      for (const id of offIds) engine.toggleHook(id, false, "grok");
      const editedTail = "# Edited UI settings\n[ui]";
      fs.writeFileSync(
        file,
        `hand_edit = "kept-${mask}"\n${fs.readFileSync(file, "utf8").replace("# UI settings\n[ui]", editedTail)}`,
      );
      const stillOff = new Set(offCmds);
      for (const cmd of offCmds) {
        engine.toggleHook(byCmd.get(cmd)!, true, "grok");
        stillOff.delete(cmd);
        const textMid = fs.readFileSync(file, "utf8");
        assert.ok(textMid.includes(editedTail), `${layout.name} mask=${mask} edited comment stays above [ui]`);
        const parsedMid = parseToml(textMid) as Record<string, unknown>;
        assert.equal(parsedMid.hand_edit, `kept-${mask}`, `${layout.name} mask=${mask} hand_edit`);
        assert.equal(parsedMid.model, "grok-4.6", `${layout.name} mask=${mask} model`);
        assert.deepEqual(
          sortLoaded(independentGrokLoad(home)),
          baseline.filter((item) => !stillOff.has(item.command)),
          `${layout.name} mask=${mask} merge on ${cmd}`,
        );
      }
      write(".grok/config.toml", layout.toml);
    }
  }

  // Nested [[hooks.<Event>.hooks]] alongside a non-command/prompt handler (before and after, and standing before a second group),
  // plus empty group numbering agreement between parser and reinsertion.
  for (const order of ["cmd-then-prompt", "prompt-then-cmd"] as const) {
    const { home, write, engine } = openFixture(t, `packdeck-grok-nested-prompt-${order}-`);
    const file = path.join(home, ".grok", "config.toml");
    const cmdBlock = ["[[hooks.PostToolUse.hooks]]", 'type = "command"', 'command = "echo cmd"'].join("\n");
    const promptBlock = ["[[hooks.PostToolUse.hooks]]", 'type = "prompt"', 'prompt = "Verify result"'].join("\n");
    const toml = [
      "[[hooks.PostToolUse]]",
      'matcher = "Shell"',
      "",
      order === "cmd-then-prompt" ? `${cmdBlock}\n\n${promptBlock}` : `${promptBlock}\n\n${cmdBlock}`,
      "",
      "[[hooks.PostToolUse]]",
      'matcher = "Read"',
      "",
      "[[hooks.PostToolUse.hooks]]",
      'type = "command"',
      'command = "echo read"',
      "",
      "# Model settings",
      "[model]",
      'name = "grok-4.6"',
      "",
    ].join("\n");
    write(".grok/config.toml", toml);
    const cmdHook = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo cmd")!;
    assert.ok(cmdHook);
    engine.toggleHook(cmdHook.id, false, "grok");
    const offText = fs.readFileSync(file, "utf8");
    const offDoc = parseToml(offText) as { hooks: { PostToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command?: string; prompt?: string }> }> } };
    assert.equal(offDoc.hooks.PostToolUse.length, 2, `${order}: group header stays for prompt handler`);
    assert.equal(offDoc.hooks.PostToolUse[0].matcher, "Shell", `${order}: prompt handler stays in Shell group`);
    assert.deepEqual(offDoc.hooks.PostToolUse[0].hooks.map((h) => ({ ...h })), [{ type: "prompt", prompt: "Verify result" }]);
    assert.equal(offDoc.hooks.PostToolUse[1].matcher, "Read");
    assert.ok(offText.includes("# Model settings\n[model]"));

    // Hand-edit before restoring to exercise merge reinsertion at the exact handler position.
    fs.writeFileSync(file, `note = "kept"\n${offText}`);
    engine.toggleHook(cmdHook.id, true, "grok");
    const onDoc = parseToml(fs.readFileSync(file, "utf8")) as { note: string; hooks: { PostToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command?: string; prompt?: string }> }> } };
    assert.equal(onDoc.note, "kept");
    assert.equal(onDoc.hooks.PostToolUse.length, 2);
    assert.deepEqual(
      onDoc.hooks.PostToolUse[0].hooks.map((h) => h.type),
      order === "cmd-then-prompt" ? ["command", "prompt"] : ["prompt", "command"],
      `${order}: restored hook returns to its own position relative to prompt handler`,
    );
  }

  // Empty matcher group before a populated group of the same matcher: reinsertion returns to group 1, not empty group 0.
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-empty-group-");
    const file = path.join(home, ".grok", "config.toml");
    const toml = [
      "[[hooks.PostToolUse]]",
      'matcher = "Shell"',
      "hooks = []",
      "",
      "[[hooks.PostToolUse]]",
      'matcher = "Shell"',
      'hooks = [{ type = "command", command = "echo first" }, { type = "command", command = "echo second" }]',
      "",
    ].join("\n");
    write(".grok/config.toml", toml);
    const first = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo first")!;
    engine.toggleHook(first.id, false, "grok");
    fs.writeFileSync(file, `note = "kept"\n${fs.readFileSync(file, "utf8")}`);
    engine.toggleHook(first.id, true, "grok");
    const doc = parseToml(fs.readFileSync(file, "utf8")) as { hooks: { PostToolUse: Array<{ hooks: Array<{ command: string }> }> } };
    assert.equal(doc.hooks.PostToolUse[0].hooks.length, 0, "empty group 0 stays empty");
    assert.deepEqual(doc.hooks.PostToolUse[1].hooks.map((h) => h.command), ["echo first", "echo second"]);
  }

  // Cross-form hand edits between stash and restore stay valid TOML or refuse without losing the stashed hook.
  // Direction A: stashed from [hooks] PreToolUse = [...], hand-edited to [[hooks.PreToolUse]] (inline or nested).
  for (const [editedMatcher, editedForm] of [
    ["Shell", 'model = "grok-4.6"\n\n[[hooks.PreToolUse]]\nmatcher = "Shell"\nhooks = [{ type = "command", command = "echo other" }]\n'],
    ["Read", 'model = "grok-4.6"\n\n[[hooks.PreToolUse]]\nmatcher = "Read"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo other"\n'],
  ] as const) {
    const { home, write, engine } = openFixture(t, "packdeck-grok-xform-a-");
    const file = path.join(home, ".grok", "config.toml");
    write(".grok/config.toml", 'model = "grok-4.6"\n\n[hooks]\nPreToolUse = [{ matcher = "Shell", hooks = [{ type = "command", command = "echo saved" }] }]\n');
    const saved = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo saved")!;
    engine.toggleHook(saved.id, false, "grok");
    fs.writeFileSync(file, editedForm);
    engine.toggleHook(saved.id, true, "grok");
    const restored = fs.readFileSync(file, "utf8");
    assert.ok(parseToml(restored), `direction A (${editedMatcher}) produces valid TOML`);
    assert.deepEqual(
      sortLoaded(independentGrokLoad(home)),
      sortLoaded([
        { source: "config.toml", event: "pre_tool_use", matcher: editedMatcher, command: "echo other" },
        { source: "config.toml", event: "pre_tool_use", matcher: "Shell", command: "echo saved" },
      ]),
      `direction A (${editedMatcher}) preserves event and matcher`,
    );
  }

  // Direction B: stashed from [[hooks.PreToolUse]] inline array, hand-edited to [hooks] PreToolUse = [...].
  for (const editedMatcher of ["Shell", "Read"] as const) {
    const { home, write, engine } = openFixture(t, "packdeck-grok-xform-b-");
    const file = path.join(home, ".grok", "config.toml");
    write(".grok/config.toml", 'model = "grok-4.6"\n\n[[hooks.PreToolUse]]\nmatcher = "Shell"\nhooks = [{ type = "command", command = "echo saved" }]\n');
    const saved = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo saved")!;
    engine.toggleHook(saved.id, false, "grok");
    fs.writeFileSync(
      file,
      `model = "grok-4.6"\n\n[hooks]\nPreToolUse = [{ matcher = "${editedMatcher}", hooks = [{ type = "command", command = "echo other" }] }]\n`,
    );
    engine.toggleHook(saved.id, true, "grok");
    const restored = fs.readFileSync(file, "utf8");
    assert.ok(parseToml(restored), `direction B (${editedMatcher}) produces valid TOML`);
    assert.deepEqual(
      sortLoaded(independentGrokLoad(home)),
      sortLoaded([
        { source: "config.toml", event: "pre_tool_use", matcher: editedMatcher, command: "echo other" },
        { source: "config.toml", event: "pre_tool_use", matcher: "Shell", command: "echo saved" },
      ]),
      `direction B (${editedMatcher}) preserves event and matcher`,
    );
  }

  // Direction C: stashed from nested [[hooks.PostToolUse.hooks]], hand-edited to [hooks] PostToolUse = [...] refuses cleanly and keeps stash.
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-xform-nested-");
    const file = path.join(home, ".grok", "config.toml");
    write(".grok/config.toml", '[[hooks.PostToolUse]]\nmatcher = "Shell"\n\n[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "echo nested"\n');
    const nested = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo nested")!;
    engine.toggleHook(nested.id, false, "grok");
    const rewritten = '[hooks]\nPostToolUse = [{ matcher = "Shell", hooks = [{ type = "command", command = "echo inline" }] }]\n';
    fs.writeFileSync(file, rewritten);
    assert.throws(() => engine.toggleHook(nested.id, true, "grok"), /declared as an inline array under \[hooks\]/);
    assert.equal(fs.readFileSync(file, "utf8"), rewritten, "file unchanged on refusal");
    assert.equal(engine.hooks({ harness: "grok" }).find((h) => h.id === nested.id)?.stashed, true, "stash preserved on refusal");
  }

  // Invalid-TOML pre-write guard: if a hand edit uses an incompatible inline table `hooks = { ... }`, restore refuses and keeps stash.
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-xform-invalid-");
    const file = path.join(home, ".grok", "config.toml");
    write(".grok/config.toml", '[hooks]\nPreToolUse = [{ matcher = "Shell", hooks = [{ type = "command", command = "echo saved" }] }]\n');
    const saved = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo saved")!;
    engine.toggleHook(saved.id, false, "grok");
    const rewritten = "hooks = { PreToolUse = [] }\n";
    fs.writeFileSync(file, rewritten);
    assert.throws(() => engine.toggleHook(saved.id, true, "grok"), /invalid TOML/);
    assert.equal(fs.readFileSync(file, "utf8"), rewritten, "file unchanged on invalid TOML guard");
    assert.equal(engine.hooks({ harness: "grok" }).find((h) => h.id === saved.id)?.stashed, true, "stash preserved on invalid TOML guard");
  }

  // Parted TOML groups: when another table separates a group header from one of its hooks or subtables,
  // every hook in the parted group is marked read-only so splicing never removes its header or orphans siblings,
  // while another contiguous group of the same event stays unaffected and switchable, and disabled-hooks still resolves its name.
  const partedLayouts: Array<{
    name: string;
    toml: string;
    partedCmds: string[];
    expectedPartedNames: Record<string, string>;
    disabledLine?: string;
    disabledCmd?: string;
    keepCmd: string;
  }> = [
    {
      name: "two nested hooks parted by [ui]",
      toml: [
        "[[hooks.PreToolUse]]",
        'matcher = "Shell"',
        "",
        "[[hooks.PreToolUse.hooks]]",
        'type = "command"',
        'command = "echo parted-1"',
        "",
        "[ui]",
        'theme = "dark"',
        "",
        "[[hooks.PreToolUse.hooks]]",
        'type = "command"',
        'command = "echo parted-2"',
        "",
        "[[hooks.PreToolUse]]",
        'matcher = "Read"',
        'hooks = [{ type = "command", command = "echo keep" }]',
        "",
      ].join("\n"),
      partedCmds: ["echo parted-1", "echo parted-2"],
      expectedPartedNames: {
        "echo parted-1": "user:pre_tool_use[0].hooks[0]",
        "echo parted-2": "user:pre_tool_use[0].hooks[1]",
      },
      disabledLine: "user:pre_tool_use[0].hooks[1]",
      disabledCmd: "echo parted-2",
      keepCmd: "echo keep",
    },
    {
      name: "group header parted from its only hook by [ui]",
      toml: [
        "[[hooks.PreToolUse]]",
        'matcher = "Shell"',
        "",
        "[ui]",
        'theme = "dark"',
        "",
        "[[hooks.PreToolUse.hooks]]",
        'type = "command"',
        'command = "echo parted-only"',
        "",
        "[[hooks.PreToolUse]]",
        'matcher = "Read"',
        'hooks = [{ type = "command", command = "echo keep" }]',
        "",
      ].join("\n"),
      partedCmds: ["echo parted-only"],
      expectedPartedNames: {
        "echo parted-only": "user:pre_tool_use[0].hooks[0]",
      },
      disabledLine: "user:pre_tool_use[0].hooks[0]",
      disabledCmd: "echo parted-only",
      keepCmd: "echo keep",
    },
    {
      name: "hook env subtable parted by another event table",
      toml: [
        "[[hooks.PreToolUse]]",
        'matcher = "Shell"',
        "",
        "[[hooks.PreToolUse.hooks]]",
        'type = "command"',
        'command = "echo parted-env"',
        "",
        "[[hooks.Stop]]",
        "[[hooks.Stop.hooks]]",
        'type = "command"',
        'command = "echo stop-other"',
        "",
        "[hooks.PreToolUse.hooks.env]",
        'MODE = "strict"',
        "",
        "[[hooks.PreToolUse]]",
        'matcher = "Read"',
        'hooks = [{ type = "command", command = "echo keep" }]',
        "",
      ].join("\n"),
      partedCmds: ["echo parted-env"],
      expectedPartedNames: {
        "echo parted-env": "user:pre_tool_use[0].hooks[0]",
      },
      keepCmd: "echo keep",
    },
  ];

  for (const layout of partedLayouts) {
    const { home, write, engine } = openFixture(t, "packdeck-grok-parted-");
    const file = path.join(home, ".grok", "config.toml");
    write(".grok/config.toml", layout.toml);
    const baseline = sortLoaded(independentGrokLoad(home));
    const hooks = engine.hooks({ harness: "grok" });
    for (const cmd of layout.partedCmds) {
      const h = hooks.find((item) => item.command === cmd)!;
      assert.ok(h, `${layout.name}: found ${cmd}`);
      assert.equal(h.grokHookName, layout.expectedPartedNames[cmd], `${layout.name}: ${cmd} grokHookName`);
      assert.equal(h.states[0].status, "on", `${layout.name}: ${cmd} status`);
      assert.equal(h.states[0].canToggle, false, `${layout.name}: ${cmd} read-only`);
      assert.equal(h.states[0].mode, "read-only", `${layout.name}: ${cmd} mode`);
      assert.throws(() => engine.toggleHook(h.id, false, "grok"), /cannot splice safely/);
      assert.equal(fs.readFileSync(file, "utf8"), layout.toml, `${layout.name}: file unchanged after refusing ${cmd}`);
      assert.deepEqual(sortLoaded(independentGrokLoad(home)), baseline, `${layout.name}: all hooks intact`);
    }

    // Sibling contiguous PreToolUse group remains independently switchable without disturbing the parted group.
    const keepHook = hooks.find((item) => item.command === layout.keepCmd)!;
    assert.equal(keepHook.states[0].canToggle, true, `${layout.name}: keep hook toggleable`);
    engine.toggleHook(keepHook.id, false, "grok");
    assert.deepEqual(
      sortLoaded(independentGrokLoad(home)),
      baseline.filter((item) => item.command !== layout.keepCmd),
      `${layout.name}: switching keep hook off leaves parted hooks running`,
    );
    engine.toggleHook(keepHook.id, true, "grok");
    assert.equal(fs.readFileSync(file, "utf8"), layout.toml, `${layout.name}: keep hook restored cleanly`);

    // Pre-existing disabled-hooks entry for a parted hook is recognized and can be re-enabled without editing config.toml.
    if (layout.disabledLine && layout.disabledCmd) {
      write(".grok/disabled-hooks", `${layout.disabledLine}\n`);
      const offHook = engine.hooks({ harness: "grok" }).find((item) => item.command === layout.disabledCmd)!;
      assert.equal(offHook.states[0].status, "off-external", `${layout.name}: parted hook seen off-external`);
      assert.equal(offHook.states[0].mode, "disabled-hooks", `${layout.name}: parted hook off via disabled-hooks`);
      assert.deepEqual(
        sortLoaded(independentGrokLoad(home)),
        baseline.filter((item) => item.command !== layout.disabledCmd),
        `${layout.name}: oracle agrees parted hook is disabled`,
      );
      engine.toggleHook(offHook.id, true, "grok");
      assert.equal(fs.readFileSync(file, "utf8"), layout.toml, `${layout.name}: config.toml untouched on disabled-hooks re-enable`);
      assert.deepEqual(sortLoaded(independentGrokLoad(home)), baseline, `${layout.name}: parted hook re-enabled`);
    }
  }
});

test("bounded check: all 54 Grok Build 2.0.15 event spellings and mixed-spelling buckets match disabled-hooks accurately", (t) => {
  // Every single documented & verified spelling in ~/.grok/hooks/*.json recognizes disabled-hooks, re-enables, and stashes.
  let checkedSpellings = 0;
  for (const [canonical, , spellings] of DOCUMENTED_GROK_EVENTS) {
    for (const spelling of spellings) {
      const { home, write, engine } = openFixture(t, "packdeck-grok-ev-");
      write(".grok/hooks/ev.json", `${JSON.stringify({
        hooks: { [spelling]: [{ matcher: "Shell", hooks: [{ type: "command", command: `echo ${spelling}` }] }] },
      }, null, 2)}\n`);
      const disLine = `global/ev:${canonical}[0].hooks[0]`;
      write(".grok/disabled-hooks", `${disLine}\n`);
      const [hook] = engine.hooks({ harness: "grok" });
      assert.ok(hook, spelling);
      assert.equal(hook.grokHookName, disLine, spelling);
      assert.equal(hook.states[0].status, "off-external", spelling);
      assert.equal(hook.states[0].mode, "disabled-hooks", spelling);
      assert.equal(independentGrokLoad(home).length, 0, spelling);

      engine.toggleHook(hook.id, true, "grok");
      assert.equal(independentGrokLoad(home).length, 1, `${spelling} re-enabled`);
      engine.toggleHook(hook.id, false, "grok");
      assert.equal(independentGrokLoad(home).length, 0, `${spelling} stashed`);
      engine.toggleHook(hook.id, true, "grok");
      assert.equal(independentGrokLoad(home).length, 1, `${spelling} unstashed`);
      checkedSpellings += 1;
    }
  }
  assert.equal(checkedSpellings, 54);

  // Mixed spellings sharing one canonical bucket (PreToolUse + pre_tool_use + beforeShellExecution,
  // PostToolUse + afterShellExecution + afterAgentResponse, UserPromptSubmit + beforeSubmitPrompt)
  // AND separate group bucket for SubagentStop vs SubagentEnd (both printing subagent_stop).
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-buckets-");
    write(".grok/hooks/mix.json", `${JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo ptu" }] }],
        pre_tool_use: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo snake" }] }],
        beforeShellExecution: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo bse" }] }],
        PostToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo post" }] }],
        afterAgentResponse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo aar" }] }],
        UserPromptSubmit: [{ matcher: "*", hooks: [{ type: "command", command: "echo ups" }] }],
        beforeSubmitPrompt: [{ matcher: "*", hooks: [{ type: "command", command: "echo bsp" }] }],
        SubagentStop: [{ matcher: "*", hooks: [{ type: "command", command: "echo sstop" }] }],
        SubagentEnd: [{ matcher: "*", hooks: [{ type: "command", command: "echo send" }] }],
      },
    }, null, 2)}\n`);
    const byCmd = new Map(engine.hooks({ harness: "grok" }).map((h) => [h.command!, h.grokHookName]));
    assert.equal(byCmd.get("echo ptu"), "global/mix:pre_tool_use[0].hooks[0]");
    assert.equal(byCmd.get("echo snake"), "global/mix:pre_tool_use[1].hooks[0]");
    assert.equal(byCmd.get("echo bse"), "global/mix:pre_tool_use[2].hooks[0]");
    assert.equal(byCmd.get("echo post"), "global/mix:post_tool_use[0].hooks[0]");
    assert.equal(byCmd.get("echo aar"), "global/mix:post_tool_use[1].hooks[0]");
    assert.equal(byCmd.get("echo ups"), "global/mix:user_prompt_submit[0].hooks[0]");
    assert.equal(byCmd.get("echo bsp"), "global/mix:user_prompt_submit[1].hooks[0]");
    assert.equal(byCmd.get("echo sstop"), "global/mix:subagent_stop[0].hooks[0]");
    assert.equal(byCmd.get("echo send"), "global/mix:subagent_stop[0].hooks[0]");

    // Shift guard catches removing PreToolUse when disabled-hooks names beforeShellExecution at pre_tool_use[2].hooks[0].
    write(".grok/disabled-hooks", "global/mix:pre_tool_use[2].hooks[0]\n");
    const ptu = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo ptu")!;
    const bse = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo bse")!;
    assert.equal(bse.states[0].status, "off-external");
    assert.throws(() => engine.toggleHook(ptu.id, false, "grok"), /disabled-hooks.*shift/);
    assert.equal(independentGrokLoad(home).length, 8);
  }

  // Reverse-alphabetical spelling order (pre_tool_use -> beforeShellExecution -> PreToolUse) in BOTH config.toml and JSON
  // follows Grok Build 2.0.15 file/key-insertion order (not ASCII/alphabetical sort), and interleaved [[hooks.PreToolUse]]
  // tables collect under their first-seen TOML key.
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-rev-order-");
    const revToml = [
      "[[hooks.pre_tool_use]]",
      'matcher = "Shell"',
      'hooks = [{ type = "command", command = "echo toml-snake" }]',
      "",
      "[[hooks.beforeShellExecution]]",
      'matcher = "Shell"',
      'hooks = [{ type = "command", command = "echo toml-bse" }]',
      "",
      "[[hooks.PreToolUse]]",
      'matcher = "Shell"',
      'hooks = [{ type = "command", command = "echo toml-pascal" }]',
      "",
    ].join("\n");
    write(".grok/config.toml", revToml);
    write(".grok/hooks/rev.json", `${JSON.stringify({
      hooks: {
        pre_tool_use: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo json-snake" }] }],
        beforeShellExecution: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo json-bse" }] }],
        PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo json-pascal" }] }],
      },
    }, null, 2)}\n`);
    const names = new Map(engine.hooks({ harness: "grok" }).map((h) => [h.command!, h.grokHookName]));
    assert.equal(names.get("echo toml-snake"), "user:pre_tool_use[0].hooks[0]");
    assert.equal(names.get("echo toml-bse"), "user:pre_tool_use[1].hooks[0]");
    assert.equal(names.get("echo toml-pascal"), "user:pre_tool_use[2].hooks[0]");
    assert.equal(names.get("echo json-snake"), "global/rev:pre_tool_use[0].hooks[0]");
    assert.equal(names.get("echo json-bse"), "global/rev:pre_tool_use[1].hooks[0]");
    assert.equal(names.get("echo json-pascal"), "global/rev:pre_tool_use[2].hooks[0]");

    // Disabling [0] in config.toml marks pre_tool_use (not alphabetically-first PreToolUse) off, and disabling [2] blocks stashing [0].
    write(".grok/disabled-hooks", "user:pre_tool_use[0].hooks[0]\n");
    assert.equal(engine.hooks({ harness: "grok" }).find((h) => h.command === "echo toml-snake")?.states[0].status, "off-external");
    assert.equal(engine.hooks({ harness: "grok" }).find((h) => h.command === "echo toml-pascal")?.states[0].status, "on");
    assert.equal(independentGrokLoad(home).some((h) => h.command === "echo toml-snake"), false);
    write(".grok/disabled-hooks", "user:pre_tool_use[2].hooks[0]\n");
    const tomlSnake = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo toml-snake")!;
    assert.throws(() => engine.toggleHook(tomlSnake.id, false, "grok"), /disabled-hooks.*shift/);

    // Interleaved [[hooks.PreToolUse]] around [[hooks.pre_tool_use]]: TOML collects PreToolUse first ([0], [1]), then pre_tool_use ([2]).
    write(".grok/disabled-hooks", "user:pre_tool_use[1].hooks[0]\n");
    write(".grok/config.toml", [
      "[[hooks.PreToolUse]]",
      'matcher = "Shell"',
      'hooks = [{ type = "command", command = "echo first-pascal" }]',
      "",
      "[[hooks.pre_tool_use]]",
      'matcher = "Shell"',
      'hooks = [{ type = "command", command = "echo middle-snake" }]',
      "",
      "[[hooks.PreToolUse]]",
      'matcher = "Shell"',
      'hooks = [{ type = "command", command = "echo second-pascal" }]',
      "",
    ].join("\n"));
    const interHooks = engine.hooks({ harness: "grok" }).filter((h) => h.sourceFile.endsWith("config.toml"));
    const interNames = new Map(interHooks.map((h) => [h.command!, h.grokHookName]));
    assert.equal(interNames.get("echo first-pascal"), "user:pre_tool_use[0].hooks[0]");
    assert.equal(interNames.get("echo second-pascal"), "user:pre_tool_use[1].hooks[0]");
    assert.equal(interNames.get("echo middle-snake"), "user:pre_tool_use[2].hooks[0]");
    assert.equal(interHooks.find((h) => h.command === "echo second-pascal")?.states[0].status, "off-external");
    assert.equal(independentGrokLoad(home).some((h) => h.command === "echo second-pascal"), false);
    assert.equal(independentGrokLoad(home).some((h) => h.command === "echo middle-snake"), true);
  }
});

test("bounded check: Grok hooks in colliding filenames (settings.json, settings.local.json, hooks.json) never affect Claude Code or Cursor hooks", (t) => {
  const { home, write, engine } = openFixture(t, "packdeck-grok-collision-formal-");
  const mk = (cmd: string) => `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: cmd }] }] } }, null, 2)}\n`;
  const pairs: Array<[grokFile: string, otherFile: string, grokCmd: string, otherCmd: string]> = [
    [".grok/hooks/settings.json", ".claude/settings.json", "echo grok-settings", "echo claude-settings"],
    [".grok/hooks/settings.local.json", ".claude/settings.local.json", "echo grok-local", "echo claude-local"],
    [".grok/hooks/hooks.json", ".cursor/hooks.json", "echo grok-hooks", "echo cursor-hooks"],
  ];
  for (const [gf, ofile, gcmd, ocmd] of pairs) {
    write(gf, mk(gcmd));
    write(ofile, mk(ocmd));
  }
  const baseline = sortLoaded(independentGrokLoad(home));
  assert.equal(baseline.length, 6);
  const otherOriginals = new Map(pairs.map(([, ofile]) => [ofile, fs.readFileSync(path.join(home, ofile), "utf8")]));
  const grokOriginals = new Map(pairs.map(([gf]) => [gf, fs.readFileSync(path.join(home, gf), "utf8")]));

  for (const [gf, ofile, gcmd] of pairs) {
    const hook = engine.hooks({ harness: "grok" }).find((h) => h.command === gcmd)!;
    assert.ok(hook);
    for (const harness of ["grok", undefined] as const) {
      engine.toggleHook(hook.id, false, harness, undefined, harness ? "named" : undefined);
      assert.equal(fs.existsSync(path.join(home, ".grok", "disabled-hooks")), false);
      assert.equal(fs.readFileSync(path.join(home, ofile), "utf8"), otherOriginals.get(ofile));
      assert.deepEqual(
        sortLoaded(independentGrokLoad(home)),
        baseline.filter((item) => item.command !== gcmd),
        `off ${gf} harness=${harness}`,
      );
      engine.toggleHook(hook.id, true, harness, undefined, harness ? "named" : undefined);
      assert.equal(fs.readFileSync(path.join(home, gf), "utf8"), grokOriginals.get(gf));
      assert.equal(fs.readFileSync(path.join(home, ofile), "utf8"), otherOriginals.get(ofile));
      assert.deepEqual(sortLoaded(independentGrokLoad(home)), baseline, `on ${gf} harness=${harness}`);
    }
  }
});

test("bounded check: pre-existing ~/.grok/disabled-hooks rules for hooks/*.json and config.toml, managed_config.toml immutability, subtables, tags, and saved guardrails", async (t) => {
  // 1. Exhaustive 3x3 matrix of disabledIdx x targetIdx in BOTH ~/.grok/hooks/mine.json (global/mine:) and ~/.grok/config.toml (user:).
  for (const kind of ["json", "toml"] as const) {
    for (let disabledIdx = 0; disabledIdx < 3; disabledIdx += 1) {
      for (let targetIdx = 0; targetIdx < 3; targetIdx += 1) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-grok-shift-${kind}-`);
        const relFile = kind === "json" ? ".grok/hooks/mine.json" : ".grok/config.toml";
        const content = kind === "json"
          ? `${JSON.stringify({
              hooks: {
                PreToolUse: [{
                  matcher: "Shell",
                  hooks: [
                    { type: "command", command: "echo h0" },
                    { type: "command", command: "echo h1" },
                    { type: "command", command: "echo h2" },
                  ],
                }],
              },
            }, null, 2)}\n`
          : [
              "[[hooks.PreToolUse]]",
              'matcher = "Shell"',
              'hooks = [{ type = "command", command = "echo h0" }, { type = "command", command = "echo h1" }, { type = "command", command = "echo h2" }]',
              "",
            ].join("\n");
        const prefix = kind === "json" ? "global/mine" : "user";
        const disLine = `${prefix}:pre_tool_use[0].hooks[${disabledIdx}]`;
        write(relFile, content);
        write(".grok/disabled-hooks", `${disLine}\n`);

        const hooks = engine.hooks({ harness: "grok" });
        assert.equal(hooks[disabledIdx].states[0].status, "off-external", `${kind} ${disabledIdx}`);
        assert.equal(hooks[disabledIdx].states[0].mode, "disabled-hooks", `${kind} ${disabledIdx}`);
        const rootScan = scanRootItems(homes, homes.packdeck, "smart-omission");
        assert.equal(rootScan.items.some((i) => i.kind === "hook" && i.name.includes(`echo h${disabledIdx}`)), false, `${kind} dedupe omits disabled`);
        const beforeLoaded = sortLoaded(independentGrokLoad(home));
        assert.equal(beforeLoaded.length, 2);

        if (targetIdx === disabledIdx) {
          assert.equal(engine.toggleHook(hooks[targetIdx].id, false, "grok").changed, false);
          const onRes = engine.toggleHook(hooks[targetIdx].id, true, "grok");
          assert.equal(onRes.changed, true);
          assert.equal(independentGrokLoad(home).length, 3);
        } else if (targetIdx < disabledIdx) {
          assert.throws(() => engine.toggleHook(hooks[targetIdx].id, false, "grok"), /disabled-hooks.*shift/);
          assert.throws(() => engine.switchNamedHooks([hooks[targetIdx].id], false, "grok"), /disabled-hooks.*shift/);
          assert.equal(fs.readFileSync(path.join(home, relFile), "utf8"), content);
          assert.deepEqual(sortLoaded(independentGrokLoad(home)), beforeLoaded);
        } else {
          const offRes = engine.toggleHook(hooks[targetIdx].id, false, "grok");
          assert.equal(offRes.changed, true);
          assert.deepEqual(
            sortLoaded(independentGrokLoad(home)),
            beforeLoaded.filter((item) => item.command !== `echo h${targetIdx}`),
          );
          engine.toggleHook(hooks[targetIdx].id, true, "grok");
          assert.equal(fs.readFileSync(path.join(home, relFile), "utf8"), content);
          assert.deepEqual(sortLoaded(independentGrokLoad(home)), beforeLoaded);
        }
      }
    }
  }

  // 2. Shadowed restore on both JSON and config.toml: unstashing into a slot matched by ~/.grok/disabled-hooks is refused.
  for (const kind of ["json", "toml"] as const) {
    const { write, engine } = openFixture(t, `packdeck-grok-shadow-${kind}-`);
    if (kind === "json") {
      write(".grok/hooks/mine.json", JSON.stringify({
        hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo h0" }, { type: "command", command: "echo h1" }] }] },
      }, null, 2));
    } else {
      write(".grok/config.toml", '[[hooks.PreToolUse]]\nmatcher = "Shell"\nhooks = [{ type = "command", command = "echo h0" }, { type = "command", command = "echo h1" }]\n');
    }
    const h1 = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo h1")!;
    engine.toggleHook(h1.id, false, "grok");
    write(".grok/disabled-hooks", `${kind === "json" ? "global/mine" : "user"}:pre_tool_use[0].hooks[1]\n`);
    assert.throws(() => engine.toggleHook(h1.id, true, "grok"), /keep the restored hook disabled/);
  }

  // 3. Mixed-spelling group shift on both JSON and config.toml.
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-mixed-shift-toml-");
    const toml = [
      "[[hooks.PreToolUse]]",
      'matcher = "Shell"',
      'hooks = [{ type = "command", command = "echo g0" }]',
      "",
      "[[hooks.pre_tool_use]]",
      'matcher = "Read"',
      'hooks = [{ type = "command", command = "echo g1" }]',
      "",
    ].join("\n");
    write(".grok/config.toml", toml);
    write(".grok/disabled-hooks", "user:pre_tool_use[1].hooks[0]\n");
    const hooks = engine.hooks({ harness: "grok" });
    const g0 = hooks.find((h) => h.command === "echo g0")!;
    const g1 = hooks.find((h) => h.command === "echo g1")!;
    assert.equal(g0.states[0].status, "on");
    assert.equal(g1.states[0].status, "off-external");
    assert.throws(() => engine.toggleHook(g0.id, false, "grok"), /disabled-hooks.*shift/);
    assert.equal(fs.readFileSync(path.join(home, ".grok", "config.toml"), "utf8"), toml);
  }

  // 4. ~/.grok/managed_config.toml is ALWAYS read-only and its bytes never change.
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-managed-readonly-");
    const managedToml = '[[hooks.PreToolUse]]\nmatcher = "Shell"\nhooks = [{ type = "command", command = "echo org-hook" }]\n';
    const managedPath = path.join(home, ".grok", "managed_config.toml");
    write(".grok/managed_config.toml", managedToml);
    const [hook] = engine.hooks({ harness: "grok" });
    assert.equal(hook.states[0].status, "on");
    assert.equal(hook.states[0].canToggle, false);
    assert.equal(hook.states[0].mode, "read-only");
    assert.throws(() => engine.toggleHook(hook.id, false, "grok"), /managed_config\.toml/);
    assert.throws(() => engine.switchNamedHooks([hook.id], false, "grok"), /managed_config\.toml/);
    assert.equal(fs.readFileSync(managedPath, "utf8"), managedToml);
    assert.equal(fs.existsSync(path.join(home, ".grok", "disabled-hooks")), false);

    // Pre-existing managed: entry in disabled-hooks shows off-external + read-only and leaves both files untouched.
    const dis = "managed:pre_tool_use[0].hooks[0]\n";
    write(".grok/disabled-hooks", dis);
    const [offHook] = engine.hooks({ harness: "grok" });
    assert.equal(offHook.states[0].status, "off-external");
    assert.equal(offHook.states[0].canToggle, false);
    assert.equal(offHook.states[0].mode, "read-only");
    assert.throws(() => engine.toggleHook(offHook.id, true, "grok"), /managed_config\.toml/);
    assert.equal(fs.readFileSync(managedPath, "utf8"), managedToml);
    assert.equal(fs.readFileSync(path.join(home, ".grok", "disabled-hooks"), "utf8"), dis);
  }

  // 5. Pre-existing colliding disabled-hooks line (global/settings, global/settings.local, global/hooks) refuses re-enable.
  for (const [stem, gf, ofile] of [
    ["settings", ".grok/hooks/settings.json", ".claude/settings.json"],
    ["settings.local", ".grok/hooks/settings.local.json", ".claude/settings.local.json"],
    ["hooks", ".grok/hooks/hooks.json", ".cursor/hooks.json"],
  ] as const) {
    const { home, write, engine } = openFixture(t, "packdeck-grok-col-ext-");
    const doc = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo x" }] }] } });
    write(gf, doc);
    write(ofile, doc);
    write(".grok/disabled-hooks", `global/${stem}:pre_tool_use[0].hooks[0]\n`);
    const grokHook = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === path.join(home, gf))!;
    assert.equal(grokHook.states[0].status, "off-external");
    assert.equal(grokHook.states[0].canToggle, false);
    assert.throws(() => engine.toggleHook(grokHook.id, true, "grok"), /also matches a hook in/);
  }

  // 5b. Same-file SubagentStop + SubagentEnd clash: both share subagent_stop[0].hooks[0], so re-enabling via disabled-hooks is refused in both JSON and config.toml.
  for (const kind of ["json", "toml"] as const) {
    const { home, write, engine } = openFixture(t, `packdeck-grok-subagent-clash-${kind}-`);
    if (kind === "json") {
      write(".grok/hooks/sub.json", `${JSON.stringify({
        hooks: {
          SubagentStop: [
            { matcher: "*", hooks: [{ type: "command", command: "echo stop-0" }] },
            { matcher: "*", hooks: [{ type: "command", command: "echo stop-1" }] },
          ],
          SubagentEnd: [
            { matcher: "*", hooks: [{ type: "command", command: "echo end-0" }] },
          ],
        },
      }, null, 2)}\n`);
    } else {
      write(".grok/config.toml", [
        "[[hooks.SubagentStop]]",
        'matcher = "*"',
        'hooks = [{ type = "command", command = "echo stop-0" }]',
        "",
        "[[hooks.SubagentStop]]",
        'matcher = "*"',
        'hooks = [{ type = "command", command = "echo stop-1" }]',
        "",
        "[[hooks.SubagentEnd]]",
        'matcher = "*"',
        'hooks = [{ type = "command", command = "echo end-0" }]',
        "",
      ].join("\n"));
    }
    const prefix = kind === "json" ? "global/sub" : "user";
    const dis = `${prefix}:subagent_stop[0].hooks[0]\n${prefix}:subagent_stop[1].hooks[0]\n`;
    write(".grok/disabled-hooks", dis);
    const hooks = engine.hooks({ harness: "grok" });
    const stop0 = hooks.find((h) => h.command === "echo stop-0")!;
    const end0 = hooks.find((h) => h.command === "echo end-0")!;
    const stop1 = hooks.find((h) => h.command === "echo stop-1")!;
    for (const shared of [stop0, end0]) {
      assert.equal(shared.states[0].status, "off-external", `${kind} ${shared.command}`);
      assert.equal(shared.states[0].canToggle, false, `${kind} ${shared.command} read-only`);
      assert.equal(shared.states[0].mode, "read-only", `${kind} ${shared.command} mode`);
      assert.throws(() => engine.toggleHook(shared.id, true, "grok"), /also matches another hook in/);
    }
    assert.equal(fs.readFileSync(path.join(home, ".grok", "disabled-hooks"), "utf8"), dis);
    // Unshared index [1] only matches stop-1, so switching it back on succeeds without touching [0].
    assert.equal(stop1.states[0].canToggle, true, `${kind} stop-1 toggleable`);
    engine.toggleHook(stop1.id, true, "grok");
    assert.deepEqual(
      sortLoaded(independentGrokLoad(home)).map((h) => h.command),
      ["echo stop-1"],
      `${kind} only stop-1 re-enabled`,
    );
  }

  // 6. Ineffective disabled-hooks lines (whole-file or PascalCase) leave hooks on and switchable.
  for (const badLine of ["global/mine", "mine", "global/mine:PreToolUse[0].hooks[0]"]) {
    const { home, write, engine } = openFixture(t, "packdeck-grok-ineffective-");
    write(".grok/hooks/mine.json", JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo live" }] }] },
    }));
    write(".grok/disabled-hooks", `${badLine}\n`);
    const [hook] = engine.hooks({ harness: "grok" });
    assert.equal(hook.states[0].status, "on", badLine);
    assert.equal(independentGrokLoad(home).length, 1, badLine);
    engine.toggleHook(hook.id, false, "grok");
    assert.equal(independentGrokLoad(home).length, 0, badLine);
    engine.toggleHook(hook.id, true, "grok");
    assert.equal(independentGrokLoad(home).length, 1, badLine);
  }

  // 7. Stashing and unstashing a Grok hook keeps its tagKey stable and preserves nested TOML env/headers subtables.
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-tag-subtable-");
    const toml = [
      'model = "grok-4.6"',
      "",
      "[[hooks.PostToolUse]]",
      'matcher = "Shell"',
      "",
      "[[hooks.PostToolUse.hooks]]",
      'type = "http"',
      'url = "https://example.test/hook"',
      "",
      "[hooks.PostToolUse.hooks.headers]",
      'X-Trace = "abc"',
      "",
      "[[hooks.PostToolUse.hooks]]",
      'type = "command"',
      'command = "echo second"',
      "",
      "[hooks.PostToolUse.hooks.env]",
      'MODE = "strict"',
      "",
      "# UI settings",
      "[ui]",
      'theme = "dark"',
      "",
    ].join("\n");
    write(".grok/config.toml", toml);
    const before = engine.hooks({ harness: "grok" });
    const httpHook = before.find((h) => h.kind === "http")!;
    const cmdHook = before.find((h) => h.command === "echo second")!;
    assert.ok(httpHook.tagKey && cmdHook.tagKey);

    engine.toggleHook(httpHook.id, false, "grok");
    const stashedHttp = engine.hooks({ harness: "grok" }).find((h) => h.id === httpHook.id)!;
    assert.equal(stashedHttp.stashed, true);
    assert.equal(stashedHttp.tagKey, httpHook.tagKey);
    assert.ok(engine.readHook(httpHook.id).content.includes('X-Trace = "abc"'));
    const midParsed = parseToml(fs.readFileSync(path.join(home, ".grok", "config.toml"), "utf8")) as Record<string, unknown>;
    assert.equal(midParsed.model, "grok-4.6");
    assert.equal(independentGrokLoad(home).length, 1);

    fs.writeFileSync(path.join(home, ".grok", "config.toml"), `extra = "kept"\n${fs.readFileSync(path.join(home, ".grok", "config.toml"), "utf8")}`);
    engine.toggleHook(httpHook.id, true, "grok");
    const restoredText = fs.readFileSync(path.join(home, ".grok", "config.toml"), "utf8");
    assert.ok(restoredText.includes('extra = "kept"'));
    assert.ok(restoredText.includes('X-Trace = "abc"'));
    assert.ok(restoredText.includes('MODE = "strict"'));
    assert.ok(restoredText.includes("# UI settings\n[ui]"));
    assert.equal(independentGrokLoad(home).length, 2);
  }

  // 8. Guardrail cases saved by main (positional grokHookName + old positional hookId) remain visible, runnable, and removable.
  {
    const { home, homes, write, engine } = openFixture(t, "packdeck-grok-guardrails-");
    const scriptPath = path.join(home, ".grok", "hooks", "check.mjs");
    write(".grok/hooks/check.mjs", 'process.stdout.write(JSON.stringify({ decision: "allow" }));\n');
    const cmd = `${process.execPath} "${scriptPath}"`;
    const jsonFile = path.join(home, ".grok", "hooks", "guard.json");
    const tomlFile = path.join(home, ".grok", "config.toml");
    write(".grok/hooks/guard.json", `${JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: cmd }] }] },
    }, null, 2)}\n`);
    write(".grok/config.toml", [
      "[[hooks.PreToolUse]]",
      'matcher = "Shell"',
      `hooks = [{ type = "command", command = ${JSON.stringify(cmd)} }]`,
      "",
      "[[hooks.PostToolUse]]",
      'matcher = "Shell"',
      "",
      "[[hooks.PostToolUse.hooks]]",
      'type = "prompt"',
      'prompt = "Check first"',
      "",
      "[[hooks.PostToolUse.hooks]]",
      'type = "command"',
      `command = ${JSON.stringify(cmd)}`,
      "",
    ].join("\n"));

    const hooks = engine.hooks({ harness: "grok" });
    const jsonHook = hooks.find((h) => h.sourceFile === jsonFile)!;
    const tomlHook = hooks.find((h) => h.sourceFile === tomlFile && h.rawEvent === "PreToolUse")!;
    const nestedAfterPromptHook = hooks.find((h) => h.sourceFile === tomlFile && h.rawEvent === "PostToolUse")!;
    assert.equal(nestedAfterPromptHook.hookIndex, 1, "nested hookIndex counts prompt handler before command");
    const oldKey = (hook: typeof jsonHook, oldGrokName: string, oldHookIndex = hook.hookIndex) =>
      createHash("sha256").update(JSON.stringify([
        hook.rootId, hook.sourceFile, hook.groupName, hook.partId, hook.rawEvent ?? hook.event, hook.matcher,
        hook.groupIndex, oldHookIndex, oldGrokName, hook.kind, hook.command, hook.argv,
      ]), "utf8").digest("hex");

    const jsonCaseId = "11111111-1111-4111-8111-111111111111";
    const tomlCaseId = "22222222-2222-4222-8222-222222222222";
    const nestedCaseId = "33333333-3333-4333-8333-333333333333";
    const oldJsonId = "grok:global/guard:PreToolUse[0].hooks[0]";
    const oldTomlId = "grok:config.toml:PreToolUse[0].hooks[0]";
    const oldNestedId = "grok:config.toml:PostToolUse[0].hooks[1]";
    fs.writeFileSync(path.join(homes.packdeck, "hook-guardrails.json"), JSON.stringify({
      version: 1,
      cases: [
        {
          id: jsonCaseId,
          hookId: oldJsonId,
          hookKey: oldKey(jsonHook, "global/guard:PreToolUse[0].hooks[0]"),
          name: "Allow shell check (json)",
          expect: "allow",
          dialect: "grok",
          event: "PreToolUse",
          stdinJson: '{"tool_name":"Shell","tool_input":{"command":"ls"}}',
        },
        {
          id: tomlCaseId,
          hookId: oldTomlId,
          hookKey: oldKey(tomlHook, "config.toml:PreToolUse[0].hooks[0]"),
          name: "Allow shell check (toml)",
          expect: "allow",
          dialect: "grok",
          event: "PreToolUse",
          stdinJson: '{"tool_name":"Shell","tool_input":{"command":"ls"}}',
        },
        {
          id: nestedCaseId,
          hookId: oldNestedId,
          hookKey: oldKey(nestedAfterPromptHook, "config.toml:PostToolUse[0].hooks[1]", 1),
          name: "Allow shell check (nested after prompt)",
          expect: "allow",
          dialect: "grok",
          event: "PostToolUse",
          stdinJson: '{"tool_name":"Shell","tool_input":{"command":"ls"}}',
        },
      ],
    }, null, 2));

    // Visible via BOTH the new hash-based id and the old positional id, including while stashed.
    for (const [hook, oldId, caseId] of [
      [jsonHook, oldJsonId, jsonCaseId],
      [tomlHook, oldTomlId, tomlCaseId],
      [nestedAfterPromptHook, oldNestedId, nestedCaseId],
    ] as const) {
      assert.equal(hookGuardrails(homes, homes.packdeck, hook.id).length, 1);
      assert.equal(hookGuardrails(homes, homes.packdeck, oldId).length, 1);
      const preview = previewHookGuardrails(homes, homes.packdeck, hook.id);
      assert.equal(preview.cases.length, 1);
      const verified = await verifyHookGuardrails(homes, homes.packdeck, hook.id, preview.previewHash);
      assert.equal(verified.length, 1);
      assert.equal(verified[0].passed, true);
      engine.toggleHook(hook.id, false, "grok");
      assert.equal(hookGuardrails(homes, homes.packdeck, hook.id).length, 1, "still visible while stashed");
      engine.toggleHook(hook.id, true, "grok");
      removeHookGuardrail(homes, homes.packdeck, hook.id, caseId);
      assert.equal(hookGuardrails(homes, homes.packdeck, hook.id).length, 0);
    }
  }
});
