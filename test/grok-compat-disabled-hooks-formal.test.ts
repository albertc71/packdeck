// Intent: a fixed bug - when Packdeck switched a hook in ~/.claude/settings.json, ~/.claude/settings.local.json, or
// ~/.cursor/hooks.json, nothing checked ~/.grok/disabled-hooks, so removing or inserting a hook shifted positional
// entries (global/settings:, global/settings.local:, global/hooks:) onto other hooks in Grok Build. Switching any hook
// or set of hooks off or on (or restoring stashed hooks) in those three files must keep every hook switched off in Grok
// Build off and switch no other hook off in its place, or stop with a reason and leave every file unchanged.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { loadStashedHooks } from "../src/hooks.ts";
import { homesFromEnv } from "../src/paths.ts";
import { commandHome } from "./command-home.ts";

// Empirically verified Grok Build 2.0.15 event spellings: [canonical snake_case, group-numbering bucket, spellings].
const GROK_EVENTS: ReadonlyArray<readonly [canonical: string, bucket: string, spellings: readonly string[]]> = [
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
  for (const [canonical, bucket, spellings] of GROK_EVENTS) {
    if (spellings.includes(rawEvent)) return { canonical, bucket };
  }
  return null;
}

interface OracleLoadedHook {
  source: string;
  event: string;
  matcher: string;
  target: string;
  grokName: string;
  disabled: boolean;
}

// Independent oracle matching Grok Build 2.0.15's observed loader (never importing src/dedupe.ts or src/hooks.ts):
// every plain object in an event array occupies a group index (including flat entries without a hooks array and empty
// groups), raw hook array indices are preserved even across invalid entries, and disabled-hooks matches exact names.
function independentGrokCompatLoad(
  home: string,
  compat: { claude: boolean; cursor: boolean } = { claude: true, cursor: true },
): OracleLoadedHook[] {
  const disabledFile = path.join(home, ".grok", "disabled-hooks");
  const disabled = new Set<string>();
  if (fs.existsSync(disabledFile) && fs.lstatSync(disabledFile).isFile()) {
    for (const line of fs.readFileSync(disabledFile, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) disabled.add(trimmed);
    }
  }
  const out: OracleLoadedHook[] = [];
  const readFile = (rel: string, stem: string): void => {
    const file = path.join(home, rel);
    if (!fs.existsSync(file)) return;
    const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks?: Record<string, unknown> };
    if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) return;
    const bucketCounts = new Map<string, number>();
    for (const [rawEvent, groups] of Object.entries(doc.hooks)) {
      if (!Array.isArray(groups)) continue;
      const spec = oracleEventSpec(rawEvent);
      if (!spec) continue;
      for (const group of groups) {
        if (!group || typeof group !== "object" || Array.isArray(group)) continue;
        const gi = bucketCounts.get(spec.bucket) ?? 0;
        bucketCounts.set(spec.bucket, gi + 1);
        const rec = group as { matcher?: unknown; hooks?: unknown };
        if (!Array.isArray(rec.hooks)) continue;
        const matcher = typeof rec.matcher === "string" ? rec.matcher : "";
        for (let hi = 0; hi < rec.hooks.length; hi += 1) {
          const item = rec.hooks[hi];
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const h = item as { command?: unknown; url?: unknown; prompt?: unknown };
          const target = typeof h.command === "string" && h.command !== ""
            ? h.command
            : typeof h.url === "string" && h.url !== ""
              ? h.url
              : typeof h.prompt === "string" && h.prompt !== ""
                ? h.prompt
                : "";
          if (!target) continue;
          const grokName = `global/${stem}:${spec.canonical}[${gi}].hooks[${hi}]`;
          out.push({ source: rel, event: spec.canonical, matcher, target, grokName, disabled: disabled.has(grokName) });
        }
      }
    }
  };
  if (compat.claude) {
    readFile(".claude/settings.json", "settings");
    readFile(".claude/settings.local.json", "settings.local");
  }
  if (compat.cursor) {
    readFile(".cursor/hooks.json", "hooks");
  }
  return out;
}

const activeTargets = (items: OracleLoadedHook[]) => items.filter((h) => !h.disabled).map((h) => `${h.source}|${h.event}|${h.target}`).sort();
const disabledTargets = (items: OracleLoadedHook[]) => items.filter((h) => h.disabled).map((h) => `${h.source}|${h.event}|${h.target}`).sort();

const COMPAT_FILES = [
  { rel: ".claude/settings.json", stem: "settings", extraKey: "theme", extraVal: "dark" },
  { rel: ".claude/settings.local.json", stem: "settings.local", extraKey: "localNote", extraVal: "keep" },
  { rel: ".cursor/hooks.json", stem: "hooks", extraKey: "version", extraVal: 1 },
] as const;

function openFixture(t: TestContext, prefix: string) {
  const ctx = commandHome(t, prefix);
  process.env.PACKDECK_GROK_SYSTEM_DIR = path.join(ctx.home, "etc-grok");
  const homes = homesFromEnv(process.env, ctx.home);
  for (const dir of [homes.grok, homes.claude, homes.cursor!]) fs.mkdirSync(dir, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [ctx.home], registerWithCli: false });
  return { ...ctx, homes, engine };
}

test("bounded check: 3x3 single-hook matrix and all 7 subsets across Claude settings, Claude local settings, and Cursor hooks.json", (t) => {
  for (const spec of COMPAT_FILES) {
    const content = `${JSON.stringify({
      [spec.extraKey]: spec.extraVal,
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

    for (let disabledIdx = 0; disabledIdx < 3; disabledIdx += 1) {
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[${disabledIdx}]`;

      // Single-hook 3x3 matrix
      for (let targetIdx = 0; targetIdx < 3; targetIdx += 1) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-3x3-${spec.stem}-`);
        const fullPath = path.join(home, spec.rel);
        write(spec.rel, content);
        write(".grok/disabled-hooks", `${disLine}\n`);

        const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
        assert.equal(hooks.length, 3, `${spec.rel} hooks count`);
        const baseline = independentGrokCompatLoad(home);
        assert.deepEqual(disabledTargets(baseline), [`${spec.rel}|pre_tool_use|echo h${disabledIdx}`]);
        assert.equal(activeTargets(baseline).length, 2);

        const target = hooks[targetIdx];
        if (targetIdx <= disabledIdx) {
          assert.throws(
            () => engine.toggleHook(target.id, false),
            (err: Error) => err.message.includes("disabled-hooks") && err.message.includes(disLine) && /shift/.test(err.message),
            `${spec.rel} off d=${disabledIdx} t=${targetIdx}`,
          );
          assert.throws(
            () => engine.switchNamedHooks([target.id], false),
            (err: Error) => err.message.includes("disabled-hooks") && err.message.includes(disLine) && err.message.endsWith("nothing was switched"),
            `${spec.rel} batch off d=${disabledIdx} t=${targetIdx}`,
          );
          assert.equal(fs.readFileSync(fullPath, "utf8"), content);
          assert.equal(loadStashedHooks(homes.packdeck).length, 0);
          const after = independentGrokCompatLoad(home);
          assert.deepEqual(activeTargets(after), activeTargets(baseline));
          assert.deepEqual(disabledTargets(after), disabledTargets(baseline));
        } else {
          const off = engine.toggleHook(target.id, false);
          assert.equal(off.changed, true);
          const mid = independentGrokCompatLoad(home);
          assert.deepEqual(disabledTargets(mid), disabledTargets(baseline), `${spec.rel} disabled hook stays off`);
          assert.deepEqual(
            activeTargets(mid),
            activeTargets(baseline).filter((item) => !item.endsWith(`|echo h${targetIdx}`)),
            `${spec.rel} only target stopped`,
          );

          const on = engine.toggleHook(target.id, true);
          assert.equal(on.changed, true);
          assert.equal(fs.readFileSync(fullPath, "utf8"), content, `${spec.rel} exact bytes restored`);
          const end = independentGrokCompatLoad(home);
          assert.deepEqual(activeTargets(end), activeTargets(baseline));
          assert.deepEqual(disabledTargets(end), disabledTargets(baseline));
        }
      }

      // All 7 non-empty subsets via switchNamedHooks
      for (let mask = 1; mask < 8; mask += 1) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-sub-${spec.stem}-`);
        const fullPath = path.join(home, spec.rel);
        write(spec.rel, content);
        write(".grok/disabled-hooks", `${disLine}\n`);
        const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
        const pickedIndices = [0, 1, 2].filter((idx) => (mask & (1 << idx)) !== 0);
        const pickedIds = pickedIndices.map((idx) => hooks[idx].id);
        const baseline = independentGrokCompatLoad(home);
        const offenders = pickedIndices.filter((idx) => idx <= disabledIdx);
        const innocent = pickedIndices.filter((idx) => idx > disabledIdx);

        if (offenders.length > 0) {
          assert.throws(
            () => engine.switchNamedHooks(pickedIds, false),
            (err: Error) => {
              const okOffenders = offenders.every((idx) => err.message.includes(hooks[idx].id));
              const okInnocent = innocent.every((idx) => !err.message.includes(hooks[idx].id));
              return okOffenders && okInnocent && err.message.includes(disLine) && err.message.endsWith("nothing was switched");
            },
            `${spec.rel} subset mask=${mask} d=${disabledIdx}`,
          );
          assert.equal(fs.readFileSync(fullPath, "utf8"), content);
          assert.equal(loadStashedHooks(homes.packdeck).length, 0);
          assert.deepEqual(activeTargets(independentGrokCompatLoad(home)), activeTargets(baseline));
          assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), disabledTargets(baseline));
        } else {
          engine.switchNamedHooks(pickedIds, false);
          const mid = independentGrokCompatLoad(home);
          assert.deepEqual(disabledTargets(mid), disabledTargets(baseline));
          assert.deepEqual(
            activeTargets(mid),
            activeTargets(baseline).filter((item) => !pickedIndices.some((idx) => item.endsWith(`|echo h${idx}`))),
          );
          engine.switchNamedHooks(pickedIds, true);
          assert.equal(fs.readFileSync(fullPath, "utf8"), content);
          assert.deepEqual(activeTargets(independentGrokCompatLoad(home)), activeTargets(baseline));
          assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), disabledTargets(baseline));
        }
      }
    }
  }
});

test("bounded check: restore/unstash (fast path, hand-edited merge, batch, and packdeck restore) never shifts or silently disables hooks in any of the three files", (t) => {
  for (const spec of COMPAT_FILES) {
    const content = `${JSON.stringify({
      [spec.extraKey]: spec.extraVal,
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

    // A. Restoring h0 into [h1, h2] when hooks[0] (h1) was disabled in Grok Build refuses on both fast path and structural merge.
    for (const handEdit of [false, true]) {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-res-shift-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      write(spec.rel, content);
      const h0 = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo h0")!;
      engine.toggleHook(h0.id, false);
      if (handEdit) {
        const doc = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Record<string, unknown>;
        doc.handEdited = true;
        fs.writeFileSync(fullPath, `${JSON.stringify(doc, null, 2)}\n`);
      }
      const beforeRestore = fs.readFileSync(fullPath, "utf8");
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[0]`;
      write(".grok/disabled-hooks", `${disLine}\n`);
      const baseline = independentGrokCompatLoad(home);
      assert.deepEqual(disabledTargets(baseline), [`${spec.rel}|pre_tool_use|echo h1`]);

      assert.throws(() => engine.toggleHook(h0.id, true), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
      assert.throws(() => engine.switchNamedHooks([h0.id], true), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
      const notices = engine.restore(true);
      assert.ok(notices.some((line) => line.includes(disLine) && /shift/.test(line)), `${spec.rel} restore notice: ${notices.join(" | ")}`);
      assert.equal(fs.readFileSync(fullPath, "utf8"), beforeRestore);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);
      assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), disabledTargets(baseline));
      assert.deepEqual(activeTargets(independentGrokCompatLoad(home)), activeTargets(baseline));
    }

    // B. Restoring h2 into [h0, h1] when hooks[2] is unmatched in disabled-hooks (even alongside matched hooks[0]) refuses naming only hooks[2].
    for (const handEdit of [false, true]) {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-res-shadow-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      write(spec.rel, content);
      const h2 = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo h2")!;
      engine.toggleHook(h2.id, false);
      if (handEdit) {
        const doc = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Record<string, unknown>;
        doc.handEdited = true;
        fs.writeFileSync(fullPath, `${JSON.stringify(doc, null, 2)}\n`);
      }
      const beforeRestore = fs.readFileSync(fullPath, "utf8");
      const line0 = `global/${spec.stem}:pre_tool_use[0].hooks[0]`;
      const line2 = `global/${spec.stem}:pre_tool_use[0].hooks[2]`;
      write(".grok/disabled-hooks", `${line0}\n${line2}\n`);
      assert.throws(
        () => engine.toggleHook(h2.id, true),
        (err: Error) => err.message.includes(line2) && !err.message.includes(line0) && /keep the restored hook disabled/.test(err.message),
      );
      assert.equal(fs.readFileSync(fullPath, "utf8"), beforeRestore);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);
    }

    // C. Restoring h2 after disabled hooks[0] succeeds on both fast path and structural merge while keeping h0 off in Grok Build.
    for (const handEdit of [false, true]) {
      const { home, write, engine } = openFixture(t, `packdeck-compat-res-after-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      write(spec.rel, content);
      const h2 = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo h2")!;
      engine.toggleHook(h2.id, false);
      if (handEdit) {
        const doc = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Record<string, unknown>;
        doc.handEdited = true;
        fs.writeFileSync(fullPath, `${JSON.stringify(doc, null, 2)}\n`);
      }
      write(".grok/disabled-hooks", `global/${spec.stem}:pre_tool_use[0].hooks[0]\n`);
      const res = engine.toggleHook(h2.id, true);
      assert.equal(res.changed, true);
      if (!handEdit) assert.equal(fs.readFileSync(fullPath, "utf8"), content);
      const loaded = independentGrokCompatLoad(home);
      assert.deepEqual(disabledTargets(loaded), [`${spec.rel}|pre_tool_use|echo h0`]);
      assert.deepEqual(activeTargets(loaded), [`${spec.rel}|pre_tool_use|echo h1`, `${spec.rel}|pre_tool_use|echo h2`]);
    }

    // D. Fast-path key-order restore across mixed event spellings: PreToolUse was above beforeShellExecution; restoring
    // PreToolUse restores key order and shifts beforeShellExecution from [0] to [1], so it must refuse.
    {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-res-keyorder-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      write(spec.rel, `${JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo first" }] }],
          beforeShellExecution: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo second" }] }],
        },
      }, null, 2)}\n`);
      const first = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo first")!;
      engine.toggleHook(first.id, false);
      const midText = fs.readFileSync(fullPath, "utf8");
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[0]`;
      write(".grok/disabled-hooks", `${disLine}\n`);
      assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), [`${spec.rel}|pre_tool_use|echo second`]);
      assert.throws(() => engine.toggleHook(first.id, true), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
      assert.equal(fs.readFileSync(fullPath, "utf8"), midText);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);
    }
  }
});

test("bounded check: identical duplicate hooks and duplicate groups still catch shifts in both directions", (t) => {
  for (const spec of [COMPAT_FILES[0], COMPAT_FILES[2]]) {
    // 1. Two identical hooks [dup, dup] in one group with hooks[0] disabled.
    {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-dup-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      const original = `${JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: "Shell",
            hooks: [
              { type: "command", command: "echo dup" },
              { type: "command", command: "echo dup" },
            ],
          }],
        },
      }, null, 2)}\n`;
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[0]`;
      write(spec.rel, original);
      write(".grok/disabled-hooks", `${disLine}\n`);
      const [h0, h1] = engine.hooks().filter((h) => h.sourceFile === fullPath);
      assert.equal(h0.hookIndex, 0);
      assert.equal(h1.hookIndex, 1);

      // Removing index 0 would shift index 1 into hooks[0] and turn the surviving duplicate off in Grok Build.
      assert.throws(() => engine.toggleHook(h0.id, false), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
      assert.throws(() => engine.switchNamedHooks([h0.id, h1.id], false), (err: Error) => err.message.includes(disLine) && err.message.includes(h0.id) && !err.message.includes(h1.id));
      assert.equal(fs.readFileSync(fullPath, "utf8"), original);

      // Removing index 1 leaves index 0 in place, and restoring index 1 works on both fast path and structural merge.
      engine.toggleHook(h1.id, false);
      assert.equal(independentGrokCompatLoad(home).filter((h) => !h.disabled).length, 0);
      assert.equal(independentGrokCompatLoad(home).filter((h) => h.disabled).length, 1);
      engine.toggleHook(h1.id, true);
      assert.equal(fs.readFileSync(fullPath, "utf8"), original);

      engine.toggleHook(h1.id, false);
      const edited = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Record<string, unknown>;
      edited.note = "kept";
      fs.writeFileSync(fullPath, `${JSON.stringify(edited, null, 2)}\n`);
      engine.toggleHook(h1.id, true);
      assert.equal(independentGrokCompatLoad(home).filter((h) => !h.disabled).length, 1);
      assert.equal(independentGrokCompatLoad(home).filter((h) => h.disabled).length, 1);
      assert.equal(loadStashedHooks(homes.packdeck).length, 0);
    }

    // 2. Stash dup0 with no disabled-hooks, then disable remaining dup1 at hooks[0]: restoring dup0 at index 0 must refuse.
    for (const handEdit of [false, true]) {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-dup-res-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      write(spec.rel, `${JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: "Shell",
            hooks: [
              { type: "command", command: "echo dup" },
              { type: "command", command: "echo dup" },
            ],
          }],
        },
      }, null, 2)}\n`);
      const [h0] = engine.hooks().filter((h) => h.sourceFile === fullPath);
      engine.toggleHook(h0.id, false);
      if (handEdit) {
        const edited = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Record<string, unknown>;
        edited.note = "kept";
        fs.writeFileSync(fullPath, `${JSON.stringify(edited, null, 2)}\n`);
      }
      const before = fs.readFileSync(fullPath, "utf8");
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[0]`;
      write(".grok/disabled-hooks", `${disLine}\n`);
      assert.throws(() => engine.toggleHook(h0.id, true), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
      assert.equal(fs.readFileSync(fullPath, "utf8"), before);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);
    }

    // 3. Two identical groups with pre_tool_use[0].hooks[0] disabled: removing/restoring group 0 refuses, group 1 succeeds.
    {
      const { home, write, engine } = openFixture(t, `packdeck-compat-dup-grp-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      const original = `${JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Shell", hooks: [{ type: "command", command: "echo dup" }] },
            { matcher: "Shell", hooks: [{ type: "command", command: "echo dup" }] },
          ],
        },
      }, null, 2)}\n`;
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[0]`;
      write(spec.rel, original);
      write(".grok/disabled-hooks", `${disLine}\n`);
      const [g0, g1] = engine.hooks().filter((h) => h.sourceFile === fullPath);
      assert.throws(() => engine.toggleHook(g0.id, false), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
      assert.equal(fs.readFileSync(fullPath, "utf8"), original);
      engine.toggleHook(g1.id, false);
      engine.toggleHook(g1.id, true);
      assert.equal(fs.readFileSync(fullPath, "utf8"), original);

      // Stash g0 without disabled-hooks, then disable remaining group [0], then try restoring g0 at group 0.
      fs.rmSync(path.join(home, ".grok", "disabled-hooks"));
      engine.toggleHook(g0.id, false);
      const mid = fs.readFileSync(fullPath, "utf8");
      write(".grok/disabled-hooks", `${disLine}\n`);
      assert.throws(() => engine.toggleHook(g0.id, true), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
      assert.equal(fs.readFileSync(fullPath, "utf8"), mid);
    }

    // 4. Restoring dup at index 0 when hooks[0] is matched AND hooks[2] is unmatched names both in the shift error.
    {
      const { home, write, engine } = openFixture(t, `packdeck-compat-dup-both-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      write(spec.rel, `${JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: "Shell",
            hooks: [
              { type: "command", command: "echo dup" },
              { type: "command", command: "echo dup" },
              { type: "command", command: "echo dup" },
            ],
          }],
        },
      }, null, 2)}\n`);
      const [h0] = engine.hooks().filter((h) => h.sourceFile === fullPath);
      engine.toggleHook(h0.id, false);
      const line0 = `global/${spec.stem}:pre_tool_use[0].hooks[0]`;
      const line2 = `global/${spec.stem}:pre_tool_use[0].hooks[2]`;
      write(".grok/disabled-hooks", `${line0}\n${line2}\n`);
      assert.throws(
        () => engine.toggleHook(h0.id, true),
        (err: Error) => err.message.includes(line0) && err.message.includes(line2) && /shift/.test(err.message),
      );
    }
  }
});

test("bounded check: flat entries, empty groups, non-command handlers, mixed event spellings, multi-group edits, and SubagentStop/SubagentEnd", (t) => {
  // 1. Flat entry before grouped entry in ~/.cursor/hooks.json occupies group index 0 in Grok Build 2.0.15.
  {
    const { home, write, engine } = openFixture(t, "packdeck-compat-cursor-flat-");
    const fullPath = path.join(home, ".cursor", "hooks.json");
    const original = `${JSON.stringify({
      version: 1,
      hooks: {
        beforeShellExecution: [
          { command: "echo flat0" },
          {
            matcher: "",
            hooks: [
              { type: "command", command: "echo g1h0" },
              { type: "command", command: "echo g1h1" },
            ],
          },
          { command: "echo flat2" },
        ],
      },
    }, null, 2)}\n`;
    const disLine = "global/hooks:pre_tool_use[1].hooks[0]";
    write(".cursor/hooks.json", original);
    write(".grok/disabled-hooks", `${disLine}\n`);
    const baseline = independentGrokCompatLoad(home);
    assert.deepEqual(disabledTargets(baseline), [".cursor/hooks.json|pre_tool_use|echo g1h0"]);
    assert.deepEqual(activeTargets(baseline), [".cursor/hooks.json|pre_tool_use|echo g1h1"]);

    const byCmd = new Map(engine.hooks().filter((h) => h.sourceFile === fullPath).map((h) => [h.command!, h.id]));
    assert.throws(() => engine.toggleHook(byCmd.get("echo flat0")!, false), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
    assert.throws(() => engine.toggleHook(byCmd.get("echo g1h0")!, false), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
    assert.equal(fs.readFileSync(fullPath, "utf8"), original);

    // Later hook in same group and trailing flat entry both stay safe to switch off and restore.
    engine.toggleHook(byCmd.get("echo g1h1")!, false);
    assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), [".cursor/hooks.json|pre_tool_use|echo g1h0"]);
    assert.deepEqual(activeTargets(independentGrokCompatLoad(home)), []);
    engine.toggleHook(byCmd.get("echo g1h1")!, true);
    assert.equal(fs.readFileSync(fullPath, "utf8"), original);

    engine.toggleHook(byCmd.get("echo flat2")!, false);
    assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), [".cursor/hooks.json|pre_tool_use|echo g1h0"]);
    assert.deepEqual(activeTargets(independentGrokCompatLoad(home)), [".cursor/hooks.json|pre_tool_use|echo g1h1"]);
    engine.toggleHook(byCmd.get("echo flat2")!, true);
    assert.equal(fs.readFileSync(fullPath, "utf8"), original);
  }

  // 2. Empty group + flat entry + invalid/http entries before command hook in ~/.claude/settings.json.
  {
    const { home, write, engine } = openFixture(t, "packdeck-compat-claude-mixed-");
    const fullPath = path.join(home, ".claude", "settings.json");
    const original = `${JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Read", hooks: [] },
          { command: "echo flat1" },
          {
            matcher: "",
            hooks: [
              { type: "command" },
              { type: "http", url: "https://example.test/h" },
              { type: "command", command: "echo g2h2" },
              { type: "command", command: "echo g2h3" },
            ],
          },
        ],
      },
    }, null, 2)}\n`;
    const disLine = "global/settings:pre_tool_use[2].hooks[2]";
    write(".claude/settings.json", original);
    write(".grok/disabled-hooks", `${disLine}\n`);
    const baseline = independentGrokCompatLoad(home);
    assert.deepEqual(disabledTargets(baseline), [".claude/settings.json|pre_tool_use|echo g2h2"]);

    const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
    const flat1 = hooks.find((h) => h.command === "echo flat1")!;
    const http1 = hooks.find((h) => h.url === "https://example.test/h")!;
    const g2h2 = hooks.find((h) => h.command === "echo g2h2")!;
    const g2h3 = hooks.find((h) => h.command === "echo g2h3")!;

    for (const blocked of [flat1, http1, g2h2]) {
      assert.throws(() => engine.toggleHook(blocked.id, false), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
      assert.equal(fs.readFileSync(fullPath, "utf8"), original);
    }
    engine.toggleHook(g2h3.id, false);
    assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), [".claude/settings.json|pre_tool_use|echo g2h2"]);
    engine.toggleHook(g2h3.id, true);
    assert.equal(fs.readFileSync(fullPath, "utf8"), original);
  }

  // 3. Multi-group same bucket: removing one of two hooks in group 0 keeps group 1 at [1], but emptying group 0 refuses.
  {
    const { home, write, engine } = openFixture(t, "packdeck-compat-multigroup-");
    const fullPath = path.join(home, ".claude", "settings.json");
    const original = `${JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Shell", hooks: [{ type: "command", command: "echo a" }, { type: "command", command: "echo b" }] },
          { matcher: "Read", hooks: [{ type: "command", command: "echo c" }] },
        ],
        PostToolUse: [
          { matcher: "Shell", hooks: [{ type: "command", command: "echo post" }] },
        ],
      },
    }, null, 2)}\n`;
    const disLine = "global/settings:pre_tool_use[1].hooks[0]";
    write(".claude/settings.json", original);
    write(".grok/disabled-hooks", `${disLine}\n`);
    const byCmd = new Map(engine.hooks().filter((h) => h.sourceFile === fullPath).map((h) => [h.command!, h.id]));

    // Unrelated PostToolUse bucket is unaffected.
    engine.toggleHook(byCmd.get("echo post")!, false);
    assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), [".claude/settings.json|pre_tool_use|echo c"]);
    engine.toggleHook(byCmd.get("echo post")!, true);

    // Emptying group 0 in a batch refuses and leaves file untouched.
    assert.throws(() => engine.switchNamedHooks([byCmd.get("echo a")!, byCmd.get("echo b")!], false), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
    assert.equal(fs.readFileSync(fullPath, "utf8"), original);

    // Removing a alone leaves [b] in group 0, keeping group 1 at [1]; then removing b refuses.
    engine.toggleHook(byCmd.get("echo a")!, false);
    assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), [".claude/settings.json|pre_tool_use|echo c"]);
    const afterA = fs.readFileSync(fullPath, "utf8");
    assert.throws(() => engine.toggleHook(byCmd.get("echo b")!, false), (err: Error) => err.message.includes(disLine) && /shift/.test(err.message));
    assert.equal(fs.readFileSync(fullPath, "utf8"), afterA);
    engine.toggleHook(byCmd.get("echo a")!, true);
    assert.equal(fs.readFileSync(fullPath, "utf8"), original);
  }

  // 4. Mixed event spellings in one bucket AND separate SubagentStop vs SubagentEnd buckets sharing subagent_stop.
  {
    const { home, write, engine } = openFixture(t, "packdeck-compat-spellings-");
    const fullPath = path.join(home, ".claude", "settings.json");
    const original = `${JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo ptu" }] }],
        beforeShellExecution: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo bse" }] }],
        SubagentStop: [
          { matcher: "*", hooks: [{ type: "command", command: "echo stop0" }] },
          { matcher: "*", hooks: [{ type: "command", command: "echo stop1" }] },
          { matcher: "*", hooks: [{ type: "command", command: "echo stop2" }] },
        ],
        SubagentEnd: [
          { matcher: "*", hooks: [{ type: "command", command: "echo end0" }] },
          { matcher: "*", hooks: [{ type: "command", command: "echo end1" }] },
        ],
      },
    }, null, 2)}\n`;
    write(".claude/settings.json", original);
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[1].hooks[0]\nglobal/settings:subagent_stop[1].hooks[0]\n");
    const byCmd = new Map(engine.hooks().filter((h) => h.sourceFile === fullPath).map((h) => [h.command!, h.id]));

    assert.throws(() => engine.toggleHook(byCmd.get("echo ptu")!, false), /pre_tool_use\[1\]\.hooks\[0\].*shift/);
    assert.throws(() => engine.toggleHook(byCmd.get("echo stop0")!, false), /subagent_stop\[1\]\.hooks\[0\].*shift/);
    assert.throws(() => engine.toggleHook(byCmd.get("echo end0")!, false), /subagent_stop\[1\]\.hooks\[0\].*shift/);
    assert.equal(fs.readFileSync(fullPath, "utf8"), original);

    engine.toggleHook(byCmd.get("echo stop2")!, false);
    assert.deepEqual(
      disabledTargets(independentGrokCompatLoad(home)),
      [
        ".claude/settings.json|pre_tool_use|echo bse",
        ".claude/settings.json|subagent_stop|echo end1",
        ".claude/settings.json|subagent_stop|echo stop1",
      ],
    );
    engine.toggleHook(byCmd.get("echo stop2")!, true);
    assert.equal(fs.readFileSync(fullPath, "utf8"), original);
  }
});

test("bounded check: compat.claude/cursor toggles, allow_managed_hooks_only, missing or unreadable disabled-hooks, and CLI exit behavior", async (t) => {
  const twoHooks = `${JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: "Shell",
        hooks: [
          { type: "command", command: "echo first" },
          { type: "command", command: "echo second" },
        ],
      }],
    },
  }, null, 2)}\n`;

  // 1. Compat off lets Claude/Cursor switch cleanly while still guarding ~/.grok/hooks/settings.json.
  for (const configToml of [
    "[compat.claude]\nhooks = false\n",
    "[compat.claude]\nenabled = false\n",
    "compat = { claude = { hooks = false } }\n",
  ]) {
    const { home, write, engine } = openFixture(t, "packdeck-compat-claude-off-");
    write(".claude/settings.json", twoHooks);
    write(".claude/settings.local.json", twoHooks);
    write(".grok/hooks/settings.json", twoHooks);
    write(".grok/config.toml", configToml);
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\nglobal/settings.local:pre_tool_use[0].hooks[1]\n");

    const claudeFirst = engine.hooks().find((h) => h.sourceFile === path.join(home, ".claude", "settings.json") && h.command === "echo first")!;
    const localFirst = engine.hooks().find((h) => h.sourceFile === path.join(home, ".claude", "settings.local.json") && h.command === "echo first")!;
    const grokFirst = engine.hooks().find((h) => h.sourceFile === path.join(home, ".grok", "hooks", "settings.json") && h.command === "echo first")!;

    engine.toggleHook(claudeFirst.id, false);
    engine.toggleHook(localFirst.id, false);
    engine.toggleHook(claudeFirst.id, true);
    engine.toggleHook(localFirst.id, true);
    assert.equal(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"), twoHooks);
    assert.equal(fs.readFileSync(path.join(home, ".claude", "settings.local.json"), "utf8"), twoHooks);
    assert.throws(() => engine.toggleHook(grokFirst.id, false), /disabled-hooks.*shift/);
  }

  for (const configToml of ["[compat.cursor]\nhooks = false\n", "[compat.cursor]\nenabled = false\n"]) {
    const { home, write, engine } = openFixture(t, "packdeck-compat-cursor-off-");
    write(".cursor/hooks.json", twoHooks);
    write(".grok/config.toml", configToml);
    write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\n");
    const cursorFirst = engine.hooks().find((h) => h.sourceFile === path.join(home, ".cursor", "hooks.json") && h.command === "echo first")!;
    engine.toggleHook(cursorFirst.id, false);
    engine.toggleHook(cursorFirst.id, true);
    assert.equal(fs.readFileSync(path.join(home, ".cursor", "hooks.json"), "utf8"), twoHooks);
  }

  // 2. allow_managed_hooks_only = true in ~/.grok/config.toml does not suppress compat hooks in Grok Build 2.0.15, so guard stays active.
  {
    const { home, write, engine } = openFixture(t, "packdeck-compat-managed-only-");
    write(".claude/settings.json", twoHooks);
    write(".cursor/hooks.json", twoHooks);
    write(".grok/config.toml", "allow_managed_hooks_only = true\n");
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\nglobal/hooks:pre_tool_use[0].hooks[1]\n");
    const claudeFirst = engine.hooks().find((h) => h.sourceFile === path.join(home, ".claude", "settings.json") && h.command === "echo first")!;
    const cursorFirst = engine.hooks().find((h) => h.sourceFile === path.join(home, ".cursor", "hooks.json") && h.command === "echo first")!;
    assert.throws(() => engine.toggleHook(claudeFirst.id, false), /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*shift/);
    assert.throws(() => engine.toggleHook(cursorFirst.id, false), /global\/hooks:pre_tool_use\[0\]\.hooks\[1\].*shift/);
  }

  // 3. Missing ~/.grok directory allows switching cleanly.
  {
    const { home, write, engine } = openFixture(t, "packdeck-compat-nogrok-");
    fs.rmSync(path.join(home, ".grok"), { recursive: true, force: true });
    write(".claude/settings.json", twoHooks);
    write(".cursor/hooks.json", twoHooks);
    const claudeFirst = engine.hooks().find((h) => h.sourceFile === path.join(home, ".claude", "settings.json") && h.command === "echo first")!;
    const cursorFirst = engine.hooks().find((h) => h.sourceFile === path.join(home, ".cursor", "hooks.json") && h.command === "echo first")!;
    engine.toggleHook(claudeFirst.id, false);
    engine.toggleHook(cursorFirst.id, false);
    engine.toggleHook(claudeFirst.id, true);
    engine.toggleHook(cursorFirst.id, true);
  }

  // 4. Unreadable ~/.grok/disabled-hooks (directory) refuses switching all three compat files while compat is enabled,
  //    but allows switching when compat for that agent is explicitly disabled.
  {
    const { home, write, engine } = openFixture(t, "packdeck-compat-unreadable-");
    for (const spec of COMPAT_FILES) write(spec.rel, twoHooks);
    fs.mkdirSync(path.join(home, ".grok", "disabled-hooks"));
    for (const spec of COMPAT_FILES) {
      const fullPath = path.join(home, spec.rel);
      const first = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo first")!;
      assert.throws(() => engine.toggleHook(first.id, false), /disabled-hooks could not be read/);
      assert.equal(fs.readFileSync(fullPath, "utf8"), twoHooks);
    }
    write(".grok/config.toml", "[compat.claude]\nhooks = false\n[compat.cursor]\nhooks = false\n");
    for (const spec of COMPAT_FILES) {
      const fullPath = path.join(home, spec.rel);
      const first = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo first")!;
      engine.toggleHook(first.id, false);
      engine.toggleHook(first.id, true);
    }
  }

  // 5. Real CLI hooks off/on end-to-end exit status, stderr, and unchanged bytes on ~/.claude/settings.json.
  {
    const { home, write, packdeck } = openFixture(t, "packdeck-compat-cli-");
    const threeHooks = `${JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: "Shell",
          hooks: [
            { type: "command", command: "echo log" },
            { type: "command", command: "echo noisy" },
            { type: "command", command: "echo guard" },
          ],
        }],
      },
    }, null, 2)}\n`;
    const fullPath = path.join(home, ".claude", "settings.json");
    write(".claude/settings.json", threeHooks);
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");

    const listed = JSON.parse((await packdeck("hooks", "list", "--json")).stdout) as Array<{ id: string; command?: string }>;
    const logId = listed.find((h) => h.command === "echo log")!.id;
    const guardId = listed.find((h) => h.command === "echo guard")!.id;

    const refusedSingle = await packdeck("hooks", "off", logId);
    assert.equal(refusedSingle.status, 1);
    assert.equal(refusedSingle.stdout, "");
    assert.match(refusedSingle.stderr, /global\/settings:pre_tool_use\[0\]\.hooks\[1\]/);
    assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);

    const refusedBatch = await packdeck("hooks", "off", logId, guardId);
    assert.equal(refusedBatch.status, 1);
    assert.equal(refusedBatch.stdout, "");
    assert.ok(refusedBatch.stderr.includes(logId) && !refusedBatch.stderr.includes(guardId));
    assert.match(refusedBatch.stderr, /nothing was switched$/);
    assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);

    const okAfter = await packdeck("hooks", "off", guardId);
    assert.equal(okAfter.status, 0, okAfter.stderr);
    assert.deepEqual(disabledTargets(independentGrokCompatLoad(home)), [".claude/settings.json|pre_tool_use|echo noisy"]);
    assert.deepEqual(activeTargets(independentGrokCompatLoad(home)), [".claude/settings.json|pre_tool_use|echo log"]);

    const okRestore = await packdeck("hooks", "on", guardId);
    assert.equal(okRestore.status, 0, okRestore.stderr);
    assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);
  }
});
