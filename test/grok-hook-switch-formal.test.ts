// Intent: a fixed bug - switching off a hook in Grok Build's own hooks folder or config wrote PascalCase or
// config.toml lines to ~/.grok/disabled-hooks that Grok Build 2.0.15 ignored, and global/settings collided with
// ~/.claude/settings.json. Switching off any set of hooks in ~/.grok/hooks/*.json or ~/.grok/config.toml must stop Grok
// Build from loading exactly those hooks without affecting siblings or colliding files, switching any set back on must
// bring back exactly those hooks and no other, and any edit that would shift or collide with an existing
// ~/.grok/disabled-hooks entry must be refused with no file changed.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parse as parseToml } from "smol-toml";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { commandHome } from "./command-home.ts";

const GROK_EVENTS: Record<string, string> = {
  session_start: "session_start",
  SessionStart: "session_start",
  sessionStart: "session_start",
  user_prompt_submit: "user_prompt_submit",
  UserPromptSubmit: "user_prompt_submit",
  pre_tool_use: "pre_tool_use",
  PreToolUse: "pre_tool_use",
  preToolUse: "pre_tool_use",
  post_tool_use: "post_tool_use",
  PostToolUse: "post_tool_use",
  postToolUse: "post_tool_use",
  post_tool_use_failure: "post_tool_use_failure",
  PostToolUseFailure: "post_tool_use_failure",
  postToolUseFailure: "post_tool_use_failure",
  stop: "stop",
  Stop: "stop",
  notification: "notification",
  Notification: "notification",
  subagent_start: "subagent_start",
  SubagentStart: "subagent_start",
  subagentStart: "subagent_start",
  subagent_stop: "subagent_stop",
  SubagentStop: "subagent_stop",
  subagentStop: "subagent_stop",
  pre_compact: "pre_compact",
  PreCompact: "pre_compact",
  preCompact: "pre_compact",
  session_end: "session_end",
  SessionEnd: "session_end",
  sessionEnd: "session_end",
};

interface GrokLoadedHook {
  source: string;
  event: string;
  matcher: string;
  command: string;
}

// Independent oracle modeling Grok Build 2.0.15's observed runtime hook loader: parses JSON with JSON.parse and TOML
// with smol-toml (never calling src/toml-edit.ts or src/hooks.ts), merges canonical snake_case group indices in JSON key
// order, applies ~/.grok/disabled-hooks only to JSON files using exact canonical names (including collisions across
// global/settings, global/settings.local and global/hooks), and loads config.toml without disabled-hooks filtering.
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

  const readJsonFile = (file: string, sourceLabel: string, stem: string): void => {
    if (!fs.existsSync(file)) return;
    const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks?: Record<string, unknown> };
    if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) return;
    const groupCounts = new Map<string, number>();
    for (const [rawEvent, groups] of Object.entries(doc.hooks)) {
      if (!Array.isArray(groups)) continue;
      const canon = Object.hasOwn(GROK_EVENTS, rawEvent) ? GROK_EVENTS[rawEvent] : null;
      if (!canon) continue;
      for (const group of groups) {
        if (!group || typeof group !== "object" || Array.isArray(group)) continue;
        const g = group as { matcher?: unknown; hooks?: unknown };
        if (!Array.isArray(g.hooks)) continue;
        const gi = groupCounts.get(canon) ?? 0;
        groupCounts.set(canon, gi + 1);
        const matcher = typeof g.matcher === "string" ? g.matcher : "";
        for (let hi = 0; hi < g.hooks.length; hi += 1) {
          const item = g.hooks[hi];
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const cmd = (item as { command?: unknown; url?: unknown }).command ?? (item as { url?: unknown }).url;
          if (typeof cmd !== "string" || cmd === "") continue;
          const key = `global/${stem}:${canon}[${gi}].hooks[${hi}]`;
          if (disabled.has(key)) continue;
          out.push({ source: sourceLabel, event: canon, matcher, command: cmd });
        }
      }
    }
  };

  const configToml = path.join(grokDir, "config.toml");
  if (fs.existsSync(configToml)) {
    const raw = fs.readFileSync(configToml, "utf8");
    const parsed = raw.trim() ? (parseToml(raw) as Record<string, unknown>) : {};
    const hooksObj = parsed.hooks;
    if (hooksObj && typeof hooksObj === "object" && !Array.isArray(hooksObj)) {
      for (const [rawEvent, groups] of Object.entries(hooksObj as Record<string, unknown>)) {
        const canon = Object.hasOwn(GROK_EVENTS, rawEvent) ? GROK_EVENTS[rawEvent] : null;
        if (!canon || !Array.isArray(groups)) continue;
        for (const group of groups) {
          if (!group || typeof group !== "object" || Array.isArray(group)) continue;
          const g = group as { matcher?: unknown; hooks?: unknown };
          if (!Array.isArray(g.hooks)) continue;
          const matcher = typeof g.matcher === "string" ? g.matcher : "";
          for (const item of g.hooks) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const cmd = (item as { command?: unknown; url?: unknown }).command ?? (item as { url?: unknown }).url;
            if (typeof cmd !== "string" || cmd === "") continue;
            out.push({ source: "config.toml", event: canon, matcher, command: cmd });
          }
        }
      }
    }
  }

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
      pre_tool_use: [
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

      // Re-enable one hook at a time: only that hook returns, never a sibling still switched off.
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

    // LIFO restore via switchNamedHooks puts back exact original bytes.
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

test("bounded check: every subset across all Grok config.toml hook shapes switches off and back on, preserves comments and hand-edits, and stays valid TOML", (t) => {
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
        "[cli]",
        'installer = "internal"',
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

      // Switch off in batch -> verify valid TOML, unrelated settings kept, stashed source readable, and exact subset loaded.
      engine.switchNamedHooks(offIds, false, "grok");
      assert.equal(fs.existsSync(path.join(home, ".grok", "disabled-hooks")), false, layout.name);
      const parsedOff = parseToml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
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

      // LIFO batch restore puts back exact original bytes.
      engine.switchNamedHooks(offIds, true, "grok");
      assert.equal(fs.readFileSync(file, "utf8"), layout.toml, `${layout.name} mask=${mask} exact bytes`);
      assert.deepEqual(sortLoaded(independentGrokLoad(home)), baseline, `${layout.name} mask=${mask} restored`);

      // Switch off sequentially, hand-edit an unrelated key, then restore in reverse/forward order one at a time.
      for (const id of offIds) engine.toggleHook(id, false, "grok");
      fs.writeFileSync(file, `hand_edit = "kept-${mask}"\n${fs.readFileSync(file, "utf8")}`);
      const stillOff = new Set(offCmds);
      for (const cmd of offCmds) {
        engine.toggleHook(byCmd.get(cmd)!, true, "grok");
        stillOff.delete(cmd);
        const parsedMid = parseToml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        assert.equal(parsedMid.hand_edit, `kept-${mask}`, `${layout.name} mask=${mask} hand_edit`);
        assert.equal(parsedMid.model, "grok-4.6", `${layout.name} mask=${mask} model`);
        assert.deepEqual(
          sortLoaded(independentGrokLoad(home)),
          baseline.filter((item) => !stillOff.has(item.command)),
          `${layout.name} mask=${mask} merge on ${cmd}`,
        );
      }
      // Reset for next subset.
      write(".grok/config.toml", layout.toml);
    }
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

test("bounded check: pre-existing ~/.grok/disabled-hooks shift, collision, unreadable, and ineffective-entry rules", (t) => {
  // 1. Exhaustive 3x3 matrix of disabledIdx x targetIdx in ~/.grok/hooks/mine.json
  for (let disabledIdx = 0; disabledIdx < 3; disabledIdx += 1) {
    for (let targetIdx = 0; targetIdx < 3; targetIdx += 1) {
      const { home, write, engine } = openFixture(t, "packdeck-grok-shift-");
      const mine = `${JSON.stringify({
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
      }, null, 2)}\n`;
      const disLine = `global/mine:pre_tool_use[0].hooks[${disabledIdx}]`;
      write(".grok/hooks/mine.json", mine);
      write(".grok/disabled-hooks", `${disLine}\n`);

      const hooks = engine.hooks({ harness: "grok" });
      assert.equal(hooks[disabledIdx].states[0].status, "off-external");
      assert.equal(hooks[disabledIdx].states[0].mode, "disabled-hooks");
      const beforeLoaded = sortLoaded(independentGrokLoad(home));
      assert.equal(beforeLoaded.length, 2);

      if (targetIdx === disabledIdx) {
        // Already off-external -> switching off is a no-op; switching on removes line and brings back only disabledIdx.
        assert.equal(engine.toggleHook(hooks[targetIdx].id, false, "grok").changed, false);
        const onRes = engine.toggleHook(hooks[targetIdx].id, true, "grok");
        assert.equal(onRes.changed, true);
        assert.equal(independentGrokLoad(home).length, 3);
      } else if (targetIdx < disabledIdx) {
        // Stashing an earlier hook would shift disabledIdx onto a later hook -> MUST refuse with zero file changes!
        assert.throws(() => engine.toggleHook(hooks[targetIdx].id, false, "grok"), /disabled-hooks.*shift/);
        assert.throws(() => engine.switchNamedHooks([hooks[targetIdx].id], false, "grok"), /disabled-hooks.*shift/);
        assert.equal(fs.readFileSync(path.join(home, ".grok", "hooks", "mine.json"), "utf8"), mine);
        assert.deepEqual(sortLoaded(independentGrokLoad(home)), beforeLoaded);
      } else {
        // Stashing a later hook leaves disabledIdx at the same index -> succeeds and keeps disabledIdx off!
        const offRes = engine.toggleHook(hooks[targetIdx].id, false, "grok");
        assert.equal(offRes.changed, true);
        assert.deepEqual(
          sortLoaded(independentGrokLoad(home)),
          beforeLoaded.filter((item) => item.command !== `echo h${targetIdx}`),
        );
        // Unstashing brings back only targetIdx while disabledIdx remains off!
        engine.toggleHook(hooks[targetIdx].id, true, "grok");
        assert.equal(fs.readFileSync(path.join(home, ".grok", "hooks", "mine.json"), "utf8"), mine);
        assert.deepEqual(sortLoaded(independentGrokLoad(home)), beforeLoaded);
      }
    }
  }

  // 2. Shadowed restore: unstashing a hook into a slot now matched by ~/.grok/disabled-hooks is refused.
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-shadow-");
    write(".grok/hooks/mine.json", JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo h0" }, { type: "command", command: "echo h1" }] }] },
    }, null, 2));
    const h1 = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo h1")!;
    engine.toggleHook(h1.id, false, "grok");
    write(".grok/disabled-hooks", "global/mine:pre_tool_use[0].hooks[1]\n");
    assert.throws(() => engine.toggleHook(h1.id, true, "grok"), /keep the restored hook disabled/);
  }

  // 3. Pre-existing colliding disabled-hooks line (global/settings, global/settings.local, global/hooks) refuses re-enable.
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

  // 4. Ineffective disabled-hooks lines (whole-file or PascalCase) leave hooks on and switchable.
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

  // 5. Mixed-spelling group shift: removing the lone hook in PreToolUse shifts pre_tool_use from group 1 to group 0 -> refused.
  {
    const { home, write, engine } = openFixture(t, "packdeck-grok-mixed-shift-");
    const doc = `${JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo g0" }] }],
        pre_tool_use: [{ matcher: "Read", hooks: [{ type: "command", command: "echo g1" }] }],
      },
    }, null, 2)}\n`;
    write(".grok/hooks/mixed.json", doc);
    write(".grok/disabled-hooks", "global/mixed:pre_tool_use[1].hooks[0]\n");
    const hooks = engine.hooks({ harness: "grok" });
    const g0 = hooks.find((h) => h.command === "echo g0")!;
    const g1 = hooks.find((h) => h.command === "echo g1")!;
    assert.equal(g0.states[0].status, "on");
    assert.equal(g1.states[0].status, "off-external");
    assert.throws(() => engine.toggleHook(g0.id, false, "grok"), /disabled-hooks.*shift/);
    assert.equal(fs.readFileSync(path.join(home, ".grok", "hooks", "mixed.json"), "utf8"), doc);
  }

  // 6. Stashing and unstashing a Grok hook keeps its tagKey stable and preserves nested TOML env/headers subtables.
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
    // Second hook and its env subtable remain untouched and valid TOML.
    const midParsed = parseToml(fs.readFileSync(path.join(home, ".grok", "config.toml"), "utf8")) as Record<string, unknown>;
    assert.equal(midParsed.model, "grok-4.6");
    assert.equal(independentGrokLoad(home).length, 1);

    // Hand-edit before restoring to verify merge path keeps both subtable and hand-edit.
    fs.writeFileSync(path.join(home, ".grok", "config.toml"), `extra = "kept"\n${fs.readFileSync(path.join(home, ".grok", "config.toml"), "utf8")}`);
    engine.toggleHook(httpHook.id, true, "grok");
    const restoredText = fs.readFileSync(path.join(home, ".grok", "config.toml"), "utf8");
    assert.ok(restoredText.includes('extra = "kept"'));
    assert.ok(restoredText.includes('X-Trace = "abc"'));
    assert.ok(restoredText.includes('MODE = "strict"'));
    assert.equal(independentGrokLoad(home).length, 2);
  }
});
