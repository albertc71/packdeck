// Intent: a fixed bug - when Packdeck switched a hook in ~/.claude/settings.json, ~/.claude/settings.local.json, or
// ~/.cursor/hooks.json, nothing checked ~/.grok/disabled-hooks, so removing or inserting a hook shifted positional
// entries (global/settings:, global/settings.local:, global/hooks:) onto or off other hooks in Grok Build. Switching
// any hook or set of hooks off or on (or restoring stashed hooks) in those three files must keep every hook switched
// off in Grok Build off and switch no other hook off in its place, or stop with an accurate reason naming the affected
// hook and leave every file unchanged.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { loadStashedHooks } from "../src/hooks.ts";
import { homesFromEnv } from "../src/paths.ts";
import { commandHome } from "./command-home.ts";
import { independentGrokHooks, type GrokOracleHook } from "./grok-loader-oracle.ts";

const activeTargets = (items: GrokOracleHook[]) =>
  items.filter((h) => !h.disabled).map((h) => `${h.source}|${h.event}|${h.command}`).sort();
const disabledTargets = (items: GrokOracleHook[]) =>
  items.filter((h) => h.disabled).map((h) => `${h.source}|${h.event}|${h.command}`).sort();

const COMPAT_FILES = [
  { rel: ".claude/settings.json", source: "claude:settings.json", stem: "settings", extraKey: "theme", extraVal: "dark" },
  { rel: ".claude/settings.local.json", source: "claude:settings.local.json", stem: "settings.local", extraKey: "localNote", extraVal: "keep" },
  { rel: ".cursor/hooks.json", source: "cursor:hooks.json", stem: "hooks", extraKey: "version", extraVal: 1 },
] as const;

function openFixture(t: TestContext, prefix: string, extraEnv?: Record<string, string>) {
  const ctx = commandHome(t, prefix);
  process.env.PACKDECK_GROK_SYSTEM_DIR = path.join(ctx.home, "etc-grok");
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) process.env[k] = v;
  }
  const homes = homesFromEnv(process.env, ctx.home);
  for (const dir of [homes.grok, homes.claude, homes.cursor!]) fs.mkdirSync(dir, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [ctx.home], registerWithCli: false });
  return { ...ctx, homes, engine };
}

function makeGroupJson(spec: (typeof COMPAT_FILES)[number], commands: readonly string[]): string {
  return `${JSON.stringify({
    [spec.extraKey]: spec.extraVal,
    hooks: {
      PreToolUse: [{
        matcher: "Shell",
        hooks: commands.map((command) => ({ type: "command", command })),
      }],
    },
  }, null, 2)}\n`;
}

// Compute from first principles whether removing targetIndices from a group of length n preserves the Grok disabled
// state of every surviving hook under disabledSet (indices in disabled-hooks).
function groupOffSurvivingChanges(n: number, disabledSet: Set<number>, removedIndices: Set<number>) {
  const unmasked: number[] = [];
  const newlyDisabled: number[] = [];
  let afterIdx = 0;
  for (let i = 0; i < n; i += 1) {
    if (removedIndices.has(i)) continue;
    const wasOff = disabledSet.has(i);
    const nowOff = disabledSet.has(afterIdx);
    if (wasOff && !nowOff) unmasked.push(i);
    if (!wasOff && nowOff) newlyDisabled.push(afterIdx);
    afterIdx += 1;
  }
  return { unmasked, newlyDisabled };
}

test("bounded check: exhaustive single-group off/on across n=1..3 (distinct and duplicate), all disabled masks, and all 3-hook subsets across all three compat files", (t) => {
  for (const spec of COMPAT_FILES) {
    for (const [n, duplicate] of [[1, false], [2, false], [2, true], [3, false], [3, true]] as const) {
      const commands = Array.from({ length: n }, (_, i) => (duplicate ? "echo dup" : `echo h${i}`));
      const content = makeGroupJson(spec, commands);

      // Every non-empty mask of disabled indices in 0..n-1 (covers single, multi-disabled, and last-place own-line cases).
      for (let disMask = 1; disMask < (1 << n); disMask += 1) {
        const disabledIndices = new Set<number>();
        const disLines: string[] = [];
        for (let i = 0; i < n; i += 1) {
          if ((disMask & (1 << i)) !== 0) {
            disabledIndices.add(i);
            disLines.push(`global/${spec.stem}:pre_tool_use[0].hooks[${i}]`);
          }
        }

        for (let targetIdx = 0; targetIdx < n; targetIdx += 1) {
          const { home, homes, write, engine } = openFixture(t, `packdeck-compat-1g-${spec.stem}-`);
          const fullPath = path.join(home, spec.rel);
          write(spec.rel, content);
          write(".grok/disabled-hooks", `${disLines.join("\n")}\n`);

          const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
          assert.equal(hooks.length, n);
          const baseline = independentGrokHooks(home);
          const { unmasked, newlyDisabled } = groupOffSurvivingChanges(n, disabledIndices, new Set([targetIdx]));
          const shouldRefuse = unmasked.length > 0 || newlyDisabled.length > 0;
          const target = hooks[targetIdx];

          if (shouldRefuse) {
            const expectedLines = new Set([
              ...unmasked.map((i) => `global/${spec.stem}:pre_tool_use[0].hooks[${i}]`),
              ...newlyDisabled.map((i) => `global/${spec.stem}:pre_tool_use[0].hooks[${i}]`),
            ]);
            assert.throws(
              () => engine.toggleHook(target.id, false),
              (err: Error) =>
                err.message.includes("disabled-hooks") &&
                /shift/.test(err.message) &&
                [...expectedLines].every((line) => err.message.includes(line)),
              `${spec.rel} n=${n} dup=${duplicate} dis=${disMask} t=${targetIdx}`,
            );
            assert.throws(
              () => engine.switchNamedHooks([target.id], false),
              (err: Error) =>
                err.message.includes("disabled-hooks") &&
                err.message.endsWith("nothing was switched") &&
                [...expectedLines].every((line) => err.message.includes(line)),
              `${spec.rel} batch n=${n} dup=${duplicate} dis=${disMask} t=${targetIdx}`,
            );
            assert.equal(fs.readFileSync(fullPath, "utf8"), content);
            assert.equal(loadStashedHooks(homes.packdeck).length, 0);
            const after = independentGrokHooks(home);
            assert.deepEqual(activeTargets(after), activeTargets(baseline));
            assert.deepEqual(disabledTargets(after), disabledTargets(baseline));
          } else {
            const off = engine.toggleHook(target.id, false);
            assert.equal(off.changed, true);
            const mid = independentGrokHooks(home);
            const expectedActiveCount = baseline.filter((h) => !h.disabled).length - (disabledIndices.has(targetIdx) ? 0 : 1);
            const expectedDisabledCount = baseline.filter((h) => h.disabled).length - (disabledIndices.has(targetIdx) ? 1 : 0);
            assert.equal(mid.filter((h) => !h.disabled).length, expectedActiveCount, `${spec.rel} mid active count`);
            assert.equal(mid.filter((h) => h.disabled).length, expectedDisabledCount, `${spec.rel} mid disabled count`);
            if (!duplicate) {
              assert.deepEqual(
                activeTargets(mid),
                disabledIndices.has(targetIdx)
                  ? activeTargets(baseline)
                  : activeTargets(baseline).filter((item) => !item.endsWith(`|echo h${targetIdx}`)),
              );
              assert.deepEqual(
                disabledTargets(mid),
                disabledIndices.has(targetIdx)
                  ? disabledTargets(baseline).filter((item) => !item.endsWith(`|echo h${targetIdx}`))
                  : disabledTargets(baseline),
              );
            }
            const stashed = loadStashedHooks(homes.packdeck);
            assert.equal(stashed.length, 1);
            if (disabledIndices.has(targetIdx)) {
              assert.equal(stashed[0].grokDisabledLine, `global/${spec.stem}:pre_tool_use[0].hooks[${targetIdx}]`);
            } else {
              assert.equal(stashed[0].grokDisabledLine, undefined);
            }

            // Switching back on restores exact bytes and keeps disabled state identical to baseline.
            const on = engine.toggleHook(target.id, true);
            assert.equal(on.changed, true);
            assert.equal(fs.readFileSync(fullPath, "utf8"), content);
            const end = independentGrokHooks(home);
            assert.deepEqual(activeTargets(end), activeTargets(baseline));
            assert.deepEqual(disabledTargets(end), disabledTargets(baseline));
          }
        }
      }
    }

    // All 7 non-empty subsets via switchNamedHooks on distinct 3-hook group across every single disabled index.
    const content3 = makeGroupJson(spec, ["echo h0", "echo h1", "echo h2"]);
    for (let disabledIdx = 0; disabledIdx < 3; disabledIdx += 1) {
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[${disabledIdx}]`;
      for (let mask = 1; mask < 8; mask += 1) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-sub-${spec.stem}-`);
        const fullPath = path.join(home, spec.rel);
        write(spec.rel, content3);
        write(".grok/disabled-hooks", `${disLine}\n`);
        const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
        const pickedIndices = [0, 1, 2].filter((idx) => (mask & (1 << idx)) !== 0);
        const pickedIds = pickedIndices.map((idx) => hooks[idx].id);
        const baseline = independentGrokHooks(home);
        // Simulate step-by-step reverse-index removal (the order that keeps every stashed entry individually restorable).
        const present = new Set([0, 1, 2]);
        const offenders: number[] = [];
        for (const idx of [...pickedIndices].reverse()) {
          const beforeList = [...present].sort((a, b) => a - b);
          const remaining = beforeList.filter((i) => i !== idx);
          let stepShifted = false;
          for (let afterPos = 0; afterPos < remaining.length; afterPos += 1) {
            const elem = remaining[afterPos];
            const wasOff = beforeList.indexOf(elem) === disabledIdx;
            const nowOff = afterPos === disabledIdx;
            if (wasOff !== nowOff) stepShifted = true;
          }
          if (stepShifted) offenders.push(idx);
          else present.delete(idx);
        }
        const innocent = pickedIndices.filter((idx) => !offenders.includes(idx));

        if (offenders.length > 0) {
          assert.throws(
            () => engine.switchNamedHooks(pickedIds, false),
            (err: Error) =>
              err.message.includes(disLine) &&
              err.message.endsWith("nothing was switched") &&
              offenders.every((idx) => err.message.includes(hooks[idx].id)) &&
              innocent.every((idx) => !err.message.includes(hooks[idx].id)),
            `${spec.rel} subset mask=${mask} d=${disabledIdx}`,
          );
          assert.equal(fs.readFileSync(fullPath, "utf8"), content3);
          assert.equal(loadStashedHooks(homes.packdeck).length, 0);
          assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(baseline));
          assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(baseline));
        } else {
          engine.switchNamedHooks(pickedIds, false);
          const mid = independentGrokHooks(home);
          assert.deepEqual(
            activeTargets(mid),
            activeTargets(baseline).filter((item) => !pickedIndices.some((idx) => item.endsWith(`|echo h${idx}`))),
          );
          assert.deepEqual(
            disabledTargets(mid),
            disabledTargets(baseline).filter((item) => !pickedIndices.some((idx) => item.endsWith(`|echo h${idx}`))),
          );
          engine.switchNamedHooks(pickedIds, true);
          assert.equal(fs.readFileSync(fullPath, "utf8"), content3);
          assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(baseline));
          assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(baseline));
        }
      }
    }
  }
});

test("bounded check: exhaustive single-group restore over every stashed index (0..2), every disabled slot (0..2), fast path and hand-edited merge, distinct and duplicate, plus last-place own-line restore guard", (t) => {
  for (const spec of COMPAT_FILES) {
    for (const duplicate of [false, true]) {
      const commands = duplicate ? ["echo dup", "echo dup", "echo dup"] : ["echo h0", "echo h1", "echo h2"];
      const original = makeGroupJson(spec, commands);

      for (let stashedIdx = 0; stashedIdx < 3; stashedIdx += 1) {
        for (let disIdx = 0; disIdx < 3; disIdx += 1) {
          for (const handEdit of [false, true]) {
            const { home, homes, write, engine } = openFixture(t, `packdeck-compat-res-${spec.stem}-`);
            const fullPath = path.join(home, spec.rel);
            write(spec.rel, original);
            const target = engine.hooks().filter((h) => h.sourceFile === fullPath)[stashedIdx];
            engine.toggleHook(target.id, false);
            if (handEdit) {
              const doc = JSON.parse(fs.readFileSync(fullPath, "utf8")) as Record<string, unknown>;
              doc.handEdited = true;
              fs.writeFileSync(fullPath, `${JSON.stringify(doc, null, 2)}\n`);
            }
            const beforeRestore = fs.readFileSync(fullPath, "utf8");
            const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[${disIdx}]`;
            write(".grok/disabled-hooks", `${disLine}\n`);
            const baseline = independentGrokHooks(home);

            // Surviving hooks occupy indices [0, 1] before restore; inserting at stashedIdx shifts indices >= stashedIdx by +1.
            let neighborShiftedOff = false;
            let neighborShiftedOnto: string | null = null;
            const remainingCommands = commands.filter((_, idx) => idx !== stashedIdx);
            for (let b = 0; b < 2; b += 1) {
              const a = b >= stashedIdx ? b + 1 : b;
              const wasOff = b === disIdx;
              const nowOff = a === disIdx;
              if (wasOff && !nowOff) neighborShiftedOff = true;
              if (!wasOff && nowOff) neighborShiftedOnto = remainingCommands[b];
            }
            const restoredLandsOnDisabled = stashedIdx === disIdx;

            if (neighborShiftedOff || neighborShiftedOnto) {
              assert.throws(
                () => engine.toggleHook(target.id, true),
                (err: Error) => {
                  const hasLine = err.message.includes(disLine) && /shift/.test(err.message);
                  // Never blame the restored hook when a neighbor moves onto an unmatched line (e.g. stashedIdx=0, disIdx=2).
                  const notWrongReason = !/keep the restored hook disabled/.test(err.message);
                  const namesNeighbor = !neighborShiftedOnto || err.message.includes(neighborShiftedOnto);
                  return hasLine && notWrongReason && namesNeighbor;
                },
                `${spec.rel} dup=${duplicate} s=${stashedIdx} d=${disIdx} hand=${handEdit}`,
              );
              assert.throws(
                () => engine.switchNamedHooks([target.id], true),
                (err: Error) => err.message.includes(disLine) && /shift/.test(err.message),
              );
              const notices = engine.restore(true);
              assert.ok(notices.some((line) => line.includes(disLine) && /shift/.test(line)));
              assert.equal(fs.readFileSync(fullPath, "utf8"), beforeRestore);
              assert.equal(loadStashedHooks(homes.packdeck).length, 1);
              assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(baseline));
              assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(baseline));
            } else if (restoredLandsOnDisabled) {
              assert.throws(
                () => engine.toggleHook(target.id, true),
                (err: Error) => err.message.includes(disLine) && /keep the restored hook disabled/.test(err.message),
                `${spec.rel} dup=${duplicate} shadowed s=${stashedIdx} d=${disIdx} hand=${handEdit}`,
              );
              assert.equal(fs.readFileSync(fullPath, "utf8"), beforeRestore);
              assert.equal(loadStashedHooks(homes.packdeck).length, 1);
            } else {
              const res = engine.toggleHook(target.id, true);
              assert.equal(res.changed, true);
              if (!handEdit) assert.equal(fs.readFileSync(fullPath, "utf8"), original);
              assert.equal(loadStashedHooks(homes.packdeck).length, 0);
              const end = independentGrokHooks(home);
              assert.equal(end.filter((h) => h.disabled).length, baseline.filter((h) => h.disabled).length);
              assert.equal(end.filter((h) => !h.disabled).length, baseline.filter((h) => !h.disabled).length + 1);
            }
          }
        }
      }
    }

    // Last-place own-line guard on restore: stash disabled last hook h2, hand-remove h0 so h2 would land at hooks[1]
    // uncovered while global/<stem>:pre_tool_use[0].hooks[2] still stands -> must refuse; removing the line allows restore.
    {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-ownline-res-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      write(spec.rel, makeGroupJson(spec, ["echo h0", "echo h1", "echo h2"]));
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[2]`;
      write(".grok/disabled-hooks", `${disLine}\n`);
      const h2 = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo h2")!;
      engine.toggleHook(h2.id, false);
      // Hand-remove h0 so only [h1] remains; restoring h2 would place it at hooks[1] where Grok Build would run it.
      write(spec.rel, makeGroupJson(spec, ["echo h1"]));
      const beforeRestore = fs.readFileSync(fullPath, "utf8");

      assert.throws(
        () => engine.toggleHook(h2.id, true),
        (err: Error) => err.message.includes(disLine) && err.message.includes("pre_tool_use[0].hooks[1]"),
      );
      assert.throws(
        () => engine.switchNamedHooks([h2.id], true),
        (err: Error) => err.message.includes(disLine) && err.message.endsWith("nothing was switched"),
      );
      const notices = engine.restore(true);
      assert.ok(notices.some((line) => line.includes(disLine)));
      assert.equal(fs.readFileSync(fullPath, "utf8"), beforeRestore);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);

      // Once the person removes the line from ~/.grok/disabled-hooks, restoring h2 succeeds cleanly.
      fs.rmSync(path.join(home, ".grok", "disabled-hooks"));
      engine.toggleHook(h2.id, true);
      assert.deepEqual(activeTargets(independentGrokHooks(home)), [`${spec.source}|pre_tool_use|echo h1`, `${spec.source}|pre_tool_use|echo h2`]);
    }
  }
});

test("bounded check: exhaustive 2-entry multi-group layouts over {flat, empty, grouped1, grouped2} across every disabled slot and target hook in both directions", (t) => {
  type GroupKind = "flat" | "empty" | "grouped1" | "grouped2";
  const kinds: GroupKind[] = ["flat", "empty", "grouped1", "grouped2"];
  const buildEntry = (kind: GroupKind, tag: string) => {
    if (kind === "flat") return { command: `echo ${tag}_flat` };
    if (kind === "empty") return { matcher: "Read", hooks: [] };
    if (kind === "grouped1") return { matcher: `M_${tag}`, hooks: [{ type: "command", command: `echo ${tag}_0` }] };
    return { matcher: `M_${tag}`, hooks: [{ type: "command", command: `echo ${tag}_0` }, { type: "command", command: `echo ${tag}_1` }] };
  };

  for (const spec of [COMPAT_FILES[0], COMPAT_FILES[2]]) {
    for (const k0 of kinds) {
      for (const k1 of kinds) {
        if ((k0 === "flat" || k0 === "empty") && (k1 === "flat" || k1 === "empty")) continue;
        const docText = `${JSON.stringify({
          [spec.extraKey]: spec.extraVal,
          hooks: { PreToolUse: [buildEntry(k0, "g0"), buildEntry(k1, "g1")] },
        }, null, 2)}\n`;

        // Enumerate every Grok-executable slot (gi, hi) in this layout.
        const slots: Array<{ gi: number; hi: number; cmd: string; line: string }> = [];
        for (const [gi, k, tag] of [[0, k0, "g0"], [1, k1, "g1"]] as const) {
          if (k === "grouped1") slots.push({ gi, hi: 0, cmd: `echo ${tag}_0`, line: `global/${spec.stem}:pre_tool_use[${gi}].hooks[0]` });
          if (k === "grouped2") {
            slots.push({ gi, hi: 0, cmd: `echo ${tag}_0`, line: `global/${spec.stem}:pre_tool_use[${gi}].hooks[0]` });
            slots.push({ gi, hi: 1, cmd: `echo ${tag}_1`, line: `global/${spec.stem}:pre_tool_use[${gi}].hooks[1]` });
          }
        }

        for (const dis of slots) {
          // Discover every switchable hook in this layout (including flat entries).
          const probe = openFixture(t, `packdeck-compat-2g-scan-${spec.stem}-`);
          probe.write(spec.rel, docText);
          const count = probe.engine.hooks().filter((h) => h.sourceFile === path.join(probe.home, spec.rel)).length;

          for (let targetPos = 0; targetPos < count; targetPos += 1) {
            const { home, write, engine } = openFixture(t, `packdeck-compat-2g-${spec.stem}-`);
            const fullPath = path.join(home, spec.rel);
            write(spec.rel, docText);
            write(".grok/disabled-hooks", `${dis.line}\n`);
            const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
            const target = hooks[targetPos];
            const baseline = independentGrokHooks(home);
            const targetIsDisabledSlot = !target.flatEntry && target.groupIndex === dis.gi && target.hookIndex === dis.hi;

            // Compute from first principles whether removing target changes any surviving slot's disabled state.
            const groupSize = (gi: number) => ((gi === 0 ? k0 : k1) === "grouped2" ? 2 : 1);
            const removesGroup = Boolean(target.flatEntry) || groupSize(target.groupIndex ?? 0) === 1;
            let survivingChanged = false;
            for (const s of slots) {
              if (!target.flatEntry && s.gi === target.groupIndex && s.hi === target.hookIndex) continue;
              let nextGi = s.gi;
              let nextHi = s.hi;
              if (removesGroup) {
                if (s.gi > (target.groupIndex ?? 0)) nextGi -= 1;
              } else if (s.gi === target.groupIndex && s.hi > (target.hookIndex ?? 0)) {
                nextHi -= 1;
              }
              const wasOff = s.gi === dis.gi && s.hi === dis.hi;
              const nowOff = nextGi === dis.gi && nextHi === dis.hi;
              if (wasOff !== nowOff) survivingChanged = true;
            }

            if (survivingChanged) {
              assert.throws(
                () => engine.toggleHook(target.id, false),
                (err: Error) => err.message.includes(dis.line) && /shift/.test(err.message),
                `${spec.rel} [${k0},${k1}] dis=${dis.line} target=${target.command}`,
              );
              assert.equal(fs.readFileSync(fullPath, "utf8"), docText);
              assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(baseline));
              assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(baseline));
            } else {
              engine.toggleHook(target.id, false);
              const mid = independentGrokHooks(home);
              assert.deepEqual(
                disabledTargets(mid),
                targetIsDisabledSlot ? [] : disabledTargets(baseline),
                `${spec.rel} [${k0},${k1}] mid disabled`,
              );
              assert.deepEqual(
                activeTargets(mid),
                target.flatEntry || targetIsDisabledSlot
                  ? activeTargets(baseline)
                  : activeTargets(baseline).filter((item) => !item.endsWith(`|${target.command}`)),
                `${spec.rel} [${k0},${k1}] mid active`,
              );
              // Switching back on restores exact bytes and baseline Grok state.
              engine.toggleHook(target.id, true);
              assert.equal(fs.readFileSync(fullPath, "utf8"), docText);
              assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(baseline));
              assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(baseline));
            }
          }
        }
      }
    }
  }
});

test("example: custom CLAUDE_CONFIG_DIR, compat toggles, allow_managed_hooks_only, unreadable disabled-hooks, mixed spellings, ~/.grok/hooks flat entry, and CLI exit behavior", async (t) => {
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

  // 1. Custom CLAUDE_CONFIG_DIR outside ~/.claude is not read by Grok Build 2.0.15, so switches proceed cleanly while ~/.claude stays guarded.
  {
    const { home, write, packdeck } = openFixture(t, "packdeck-compat-custom-claude-");
    const customDir = path.join(home, "custom-claude");
    process.env.CLAUDE_CONFIG_DIR = customDir;
    const customFile = path.join(customDir, "settings.json");
    const customLocal = path.join(customDir, "settings.local.json");
    write("custom-claude/settings.json", twoHooks);
    write("custom-claude/settings.local.json", twoHooks);
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\nglobal/settings.local:pre_tool_use[0].hooks[1]\n");

    const listed = JSON.parse((await packdeck("hooks", "list", "--json")).stdout) as Array<{ id: string; sourceFile: string; command?: string }>;
    const customFirst = listed.find((h) => h.sourceFile === customFile && h.command === "echo first")!;
    const customLocalFirst = listed.find((h) => h.sourceFile === customLocal && h.command === "echo first")!;
    assert.equal((await packdeck("hooks", "off", customFirst.id, customLocalFirst.id)).status, 0);
    assert.equal((await packdeck("hooks", "on", customFirst.id, customLocalFirst.id)).status, 0);
    assert.equal(fs.readFileSync(customFile, "utf8"), twoHooks);
    assert.equal(fs.readFileSync(customLocal, "utf8"), twoHooks);
  }

  // 2. Compat off lets Claude/Cursor switch cleanly while still guarding ~/.grok/hooks/settings.json.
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

  // 3. allow_managed_hooks_only = true does not suppress compat hooks in Grok Build 2.0.15, so guard stays active.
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

  // 4. Missing ~/.grok allows switching cleanly; unreadable ~/.grok/disabled-hooks refuses while compat is on.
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

  // 5. Empty group + flat entry + invalid/HTTP entries before command hooks in ~/.claude/settings.json and ~/.grok/hooks/mine.json.
  {
    const { home, write, engine } = openFixture(t, "packdeck-compat-mixed-entries-");
    const mixedJson = `${JSON.stringify({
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
    const claudePath = path.join(home, ".claude", "settings.json");
    const grokPath = path.join(home, ".grok", "hooks", "mine.json");
    write(".claude/settings.json", mixedJson);
    write(".grok/hooks/mine.json", mixedJson);
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[2].hooks[2]\nglobal/mine:pre_tool_use[2].hooks[2]\n");

    const loaded = independentGrokHooks(home);
    assert.deepEqual(disabledTargets(loaded), ["claude:settings.json|pre_tool_use|echo g2h2", "grok:mine.json|pre_tool_use|echo g2h2"]);

    const claudeHooks = engine.hooks().filter((h) => h.sourceFile === claudePath);
    for (const blocked of [
      claudeHooks.find((h) => h.command === "echo flat1")!,
      claudeHooks.find((h) => h.url === "https://example.test/h")!,
      claudeHooks.find((h) => h.command === "echo g2h2")!,
    ]) {
      assert.throws(() => engine.toggleHook(blocked.id, false), /global\/settings:pre_tool_use\[2\]\.hooks\[2\].*shift/);
      assert.equal(fs.readFileSync(claudePath, "utf8"), mixedJson);
    }
    const g2h3 = claudeHooks.find((h) => h.command === "echo g2h3")!;
    engine.toggleHook(g2h3.id, false);
    engine.toggleHook(g2h3.id, true);
    assert.equal(fs.readFileSync(claudePath, "utf8"), mixedJson);

    // In ~/.grok/hooks/mine.json, g2h2 is recognized as off-external and flat1 before it is refused.
    const grokHooks = engine.hooks().filter((h) => h.sourceFile === grokPath);
    assert.equal(grokHooks.find((h) => h.command === "echo g2h2")!.states[0].status, "off-external");
    assert.throws(() => engine.toggleHook(grokHooks.find((h) => h.command === "echo flat1")!.id, false), /global\/mine:pre_tool_use\[2\]\.hooks\[2\].*shift/);
  }

  // 6. Mixed event spellings (off, order-independent batch off, fast-path key-order restore) and SubagentStop/SubagentEnd.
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

    // Switching off both ptu and bse together succeeds in either argument order because bse (the last entry) leaves first.
    for (const pair of [[byCmd.get("echo ptu")!, byCmd.get("echo bse")!], [byCmd.get("echo bse")!, byCmd.get("echo ptu")!]]) {
      engine.switchNamedHooks(pair, false);
      engine.switchNamedHooks(pair, true);
      assert.equal(fs.readFileSync(fullPath, "utf8"), original);
    }

    // Fast-path key-order restore across mixed spellings: stashing PreToolUse with no off-line, then disabling [0] (bse), refuses restore.
    fs.rmSync(path.join(home, ".grok", "disabled-hooks"));
    engine.toggleHook(byCmd.get("echo ptu")!, false);
    const mid = fs.readFileSync(fullPath, "utf8");
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
    assert.throws(() => engine.toggleHook(byCmd.get("echo ptu")!, true), /pre_tool_use\[0\]\.hooks\[0\].*shift off echo bse/);
    assert.equal(fs.readFileSync(fullPath, "utf8"), mid);
  }

  // 7. Real CLI hooks off/on end-to-end exit status, stderr, last-place disabled hook allowed, and unchanged bytes.
  {
    const { home, write, packdeck } = openFixture(t, "packdeck-compat-cli-");
    const threeHooks = makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy", "echo guard"]);
    const fullPath = path.join(home, ".claude", "settings.json");
    write(".claude/settings.json", threeHooks);
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");

    const listed = JSON.parse((await packdeck("hooks", "list", "--json")).stdout) as Array<{ id: string; command?: string }>;
    const logId = listed.find((h) => h.command === "echo log")!.id;
    const noisyId = listed.find((h) => h.command === "echo noisy")!.id;
    const guardId = listed.find((h) => h.command === "echo guard")!.id;

    const refusedSingle = await packdeck("hooks", "off", logId);
    assert.equal(refusedSingle.status, 1);
    assert.equal(refusedSingle.stdout, "");
    assert.match(refusedSingle.stderr, /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*shift off echo noisy and onto echo guard/);
    assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);

    const refusedBatch = await packdeck("hooks", "off", logId, guardId);
    assert.equal(refusedBatch.status, 1);
    assert.equal(refusedBatch.stdout, "");
    assert.ok(refusedBatch.stderr.includes(logId) && !refusedBatch.stderr.includes(guardId));
    assert.match(refusedBatch.stderr, /nothing was switched$/);
    assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);

    // Switching off guard (after index 1) succeeds, then switching off noisy (now last) also succeeds and both restore cleanly.
    assert.equal((await packdeck("hooks", "off", guardId)).status, 0);
    assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
    assert.deepEqual(activeTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo log"]);

    assert.equal((await packdeck("hooks", "off", noisyId)).status, 0);
    assert.deepEqual(disabledTargets(independentGrokHooks(home)), []);
    assert.deepEqual(activeTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo log"]);

    assert.equal((await packdeck("hooks", "on", noisyId, guardId)).status, 0);
    assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);
    assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
  }
});
