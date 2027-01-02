// Intent: a fixed bug - when Packdeck switched a hook in ~/.claude/settings.json, ~/.claude/settings.local.json, or
// ~/.cursor/hooks.json, nothing checked ~/.grok/disabled-hooks, so removing or inserting a hook shifted positional
// entries (global/settings:, global/settings.local:, global/hooks:) onto or off other hooks in Grok Build. Switching
// any hook or set of hooks off or on (or restoring stashed hooks) in those three files must keep every hook switched
// off in Grok Build off and switch no other hook off in its place, or stop with an accurate reason naming the affected
// hook and leaving every file unchanged.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { leavingOut } from "../src/closed-folders.ts";
import { openEngine } from "../src/engine.ts";
import { loadStashedHooks } from "../src/hooks.ts";
import { homesFromEnv } from "../src/paths.ts";
import { settingsAclOps } from "../src/settings-access.ts";
import { caseSensitive } from "./case-folders.ts";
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

type FixtureEntry =
  | { command: string }
  | { matcher: string; hooks: Array<{ type: "command"; command: string }> };

function openFixture(t: TestContext, prefix: string, beforeWrite?: (file: string) => void) {
  const ctx = commandHome(t, prefix);
  process.env.PACKDECK_GROK_SYSTEM_DIR = path.join(ctx.home, "etc-grok");
  const homes = homesFromEnv(process.env, ctx.home);
  for (const dir of [homes.grok, homes.claude, homes.cursor!]) fs.mkdirSync(dir, { recursive: true });
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [ctx.home],
    registerWithCli: false,
    ...(beforeWrite ? { beforeWrite } : {}),
  });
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

function makePreToolUseJson(spec: (typeof COMPAT_FILES)[number], entries: readonly FixtureEntry[]): string {
  return `${JSON.stringify({
    [spec.extraKey]: spec.extraVal,
    ...(entries.length > 0 ? { hooks: { PreToolUse: entries } } : {}),
  }, null, 2)}\n`;
}

// Independent Grok Build 2.0.15 slot enumeration over fixture PreToolUse entries (every entry occupies a group index).
function enumerateFixtureGrokStates(
  entries: readonly FixtureEntry[],
  stem: string,
  disabledSet: ReadonlySet<string>,
): Map<string, { line: string; disabled: boolean }> {
  const out = new Map<string, { line: string; disabled: boolean }>();
  for (let gi = 0; gi < entries.length; gi += 1) {
    const entry = entries[gi];
    if (!("hooks" in entry)) continue;
    for (let hi = 0; hi < entry.hooks.length; hi += 1) {
      const line = `global/${stem}:pre_tool_use[${gi}].hooks[${hi}]`;
      out.set(entry.hooks[hi].command, { line, disabled: disabledSet.has(line) });
    }
  }
  return out;
}

function removeFixtureCommand(entries: readonly FixtureEntry[], cmd: string): FixtureEntry[] {
  const next: FixtureEntry[] = [];
  for (const entry of entries) {
    if ("hooks" in entry) {
      const kept = entry.hooks.filter((h) => h.command !== cmd);
      if (kept.length > 0 || entry.hooks.length === 0) next.push({ ...entry, hooks: kept });
    } else if (entry.command !== cmd) {
      next.push(entry);
    }
  }
  return next;
}

// Independent surviving-item comparison on a single group of length n (works for both distinct and duplicate commands).
function singleGroupOffOutcome(n: number, disabledSet: ReadonlySet<number>, targetIdx: number) {
  const items = Array.from({ length: n }, (_, id) => id);
  const after = items.filter((id) => id !== targetIdx);
  const unmasked: number[] = [];
  const newlyDisabled: number[] = [];
  for (const id of after) {
    const beforePos = items.indexOf(id);
    const afterPos = after.indexOf(id);
    const wasOff = disabledSet.has(beforePos);
    const nowOff = disabledSet.has(afterPos);
    if (wasOff && !nowOff) unmasked.push(beforePos);
    if (!wasOff && nowOff) newlyDisabled.push(afterPos);
  }
  return { unmasked, newlyDisabled };
}

test("bounded check: single-group off and round-trip on across n=1..3 (distinct and duplicate, all non-empty disabled masks) plus all 7 distinct 3-hook off subsets (1 disabled slot) across all three compat files", (t) => {
  for (const spec of COMPAT_FILES) {
    for (const [n, duplicate] of [[1, false], [2, false], [2, true], [3, false], [3, true]] as const) {
      const commands = Array.from({ length: n }, (_, i) => (duplicate ? "echo dup" : `echo h${i}`));
      const content = makeGroupJson(spec, commands);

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
          assert.deepEqual(hooks.map((h) => h.command), commands);
          const baseline = independentGrokHooks(home);
          const { unmasked, newlyDisabled } = singleGroupOffOutcome(n, disabledIndices, targetIdx);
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
                /leave .* to keep .* off in Grok Build/.test(err.message) &&
                /only if you want/.test(err.message) &&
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
            assert.equal(
              stashed[0].grokDisabledLine,
              disabledIndices.has(targetIdx) ? `global/${spec.stem}:pre_tool_use[0].hooks[${targetIdx}]` : undefined,
            );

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

    const distinctCommands = ["echo h0", "echo h1", "echo h2"];
    const content3 = makeGroupJson(spec, distinctCommands);
    for (let disabledIdx = 0; disabledIdx < 3; disabledIdx += 1) {
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[${disabledIdx}]`;
      for (let mask = 1; mask < 8; mask += 1) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-sub-${spec.stem}-`);
        const fullPath = path.join(home, spec.rel);
        write(spec.rel, content3);
        write(".grok/disabled-hooks", `${disLine}\n`);
        const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
        assert.deepEqual(hooks.map((h) => h.command), distinctCommands);
        const pickedIndices = [0, 1, 2].filter((idx) => (mask & (1 << idx)) !== 0);
        const pickedIds = pickedIndices.map((idx) => hooks[idx].id);
        const baseline = independentGrokHooks(home);
        // Reverse-index removal preserves an exact reverse-order restore across the batch.
        const present = new Set([0, 1, 2]);
        const offenders: number[] = [];
        for (const idx of [...pickedIndices].reverse()) {
          const beforeList = [...present].sort((a, b) => a - b);
          const remaining = beforeList.filter((i) => i !== idx);
          let stepShifted = false;
          for (const elem of remaining) {
            if ((beforeList.indexOf(elem) === disabledIdx) !== (remaining.indexOf(elem) === disabledIdx)) {
              stepShifted = true;
            }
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

test("bounded check: single-group restore over every stashed index (0..2), every disabled slot (0..2), fast path and hand-edited merge, distinct and duplicate across all three compat files", (t) => {
  for (const spec of COMPAT_FILES) {
    for (const duplicate of [false, true]) {
      const commands = duplicate ? ["echo dup", "echo dup", "echo dup"] : ["echo h0", "echo h1", "echo h2"];
      const original = makeGroupJson(spec, commands);
      const allItems = commands.map((cmd, id) => ({ id, cmd }));

      for (let stashedIdx = 0; stashedIdx < 3; stashedIdx += 1) {
        for (let disIdx = 0; disIdx < 3; disIdx += 1) {
          for (const handEdit of [false, true]) {
            const { home, homes, write, engine } = openFixture(t, `packdeck-compat-res-${spec.stem}-`);
            const fullPath = path.join(home, spec.rel);
            write(spec.rel, original);
            const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
            assert.deepEqual(hooks.map((h) => h.command), commands);
            const target = hooks[stashedIdx];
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

            const beforeItems = allItems.filter((item) => item.id !== stashedIdx);
            const afterItems = allItems;
            let neighborShiftedOff = false;
            let neighborShiftedOnto: string | null = null;
            for (const item of beforeItems) {
              const wasOff = beforeItems.indexOf(item) === disIdx;
              const nowOff = afterItems.indexOf(item) === disIdx;
              if (wasOff && !nowOff) neighborShiftedOff = true;
              if (!wasOff && nowOff) neighborShiftedOnto = item.cmd;
            }
            const restoredLandsOnDisabled = afterItems.findIndex((item) => item.id === stashedIdx) === disIdx;

            if (neighborShiftedOff || neighborShiftedOnto) {
              assert.throws(
                () => engine.toggleHook(target.id, true),
                (err: Error) => {
                  const hasLine = err.message.includes(disLine) && /shift/.test(err.message);
                  const notWrongReason = !/keep the restored hook disabled/.test(err.message);
                  const namesNeighbor = !neighborShiftedOnto || err.message.includes(neighborShiftedOnto);
                  const conditionalAdvice = /leave .* to keep .* off in Grok Build/.test(err.message) && /only if you want/.test(err.message);
                  return hasLine && notWrongReason && namesNeighbor && conditionalAdvice;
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
                (err: Error) =>
                  err.message.includes(disLine) &&
                  /keep the restored hook disabled/.test(err.message) &&
                  /leave .* in .* to keep/.test(err.message) &&
                  /only if you want/.test(err.message),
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

    {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-ownline-res-${spec.stem}-`);
      const fullPath = path.join(home, spec.rel);
      write(spec.rel, makeGroupJson(spec, ["echo h0", "echo h1", "echo h2"]));
      const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[2]`;
      write(".grok/disabled-hooks", `${disLine}\n`);
      const h2 = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo h2")!;
      engine.toggleHook(h2.id, false);
      write(spec.rel, makeGroupJson(spec, ["echo h1"]));
      const beforeRestore = fs.readFileSync(fullPath, "utf8");

      assert.throws(
        () => engine.toggleHook(h2.id, true),
        (err: Error) =>
          err.message.includes(disLine) &&
          err.message.includes("pre_tool_use[0].hooks[1]") &&
          /leave it stashed/.test(err.message) &&
          /only if you want/.test(err.message),
      );
      assert.throws(
        () => engine.switchNamedHooks([h2.id], true),
        (err: Error) => err.message.includes(disLine) && err.message.endsWith("nothing was switched"),
      );
      const notices = engine.restore(true);
      assert.ok(notices.some((line) => line.includes(disLine)));
      assert.equal(fs.readFileSync(fullPath, "utf8"), beforeRestore);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);

      fs.rmSync(path.join(home, ".grok", "disabled-hooks"));
      engine.toggleHook(h2.id, true);
      assert.deepEqual(activeTargets(independentGrokHooks(home)), [`${spec.source}|pre_tool_use|echo h1`, `${spec.source}|pre_tool_use|echo h2`]);
    }
  }
});

test("bounded check: all 12 two-entry multi-group layouts over {flat, empty, grouped1, grouped2} across all three compat files — off (plus round-trip on) and stashed restore against every disabled slot", (t) => {
  type GroupKind = "flat" | "empty" | "grouped1" | "grouped2";
  const kinds: GroupKind[] = ["flat", "empty", "grouped1", "grouped2"];
  const buildEntry = (kind: GroupKind, tag: string): FixtureEntry => {
    if (kind === "flat") return { command: `echo ${tag}_flat` };
    if (kind === "empty") return { matcher: "Read", hooks: [] };
    if (kind === "grouped1") return { matcher: `M_${tag}`, hooks: [{ type: "command", command: `echo ${tag}_0` }] };
    return { matcher: `M_${tag}`, hooks: [{ type: "command", command: `echo ${tag}_0` }, { type: "command", command: `echo ${tag}_1` }] };
  };
  const targetsOf = (kind: GroupKind, tag: string): Array<{ cmd: string; flat: boolean }> => {
    if (kind === "flat") return [{ cmd: `echo ${tag}_flat`, flat: true }];
    if (kind === "empty") return [];
    if (kind === "grouped1") return [{ cmd: `echo ${tag}_0`, flat: false }];
    return [{ cmd: `echo ${tag}_0`, flat: false }, { cmd: `echo ${tag}_1`, flat: false }];
  };

  for (const spec of COMPAT_FILES) {
    for (const k0 of kinds) {
      for (const k1 of kinds) {
        if ((k0 === "flat" || k0 === "empty") && (k1 === "flat" || k1 === "empty")) continue;
        const fullEntries: FixtureEntry[] = [buildEntry(k0, "g0"), buildEntry(k1, "g1")];
        const docText = makePreToolUseJson(spec, fullEntries);
        const expectedTargets = [...targetsOf(k0, "g0"), ...targetsOf(k1, "g1")];
        const allSlots = [...enumerateFixtureGrokStates(fullEntries, spec.stem, new Set()).entries()]
          .map(([cmd, { line }]) => ({ cmd, line }));

        for (const dis of allSlots) {
          const disabledSet = new Set([dis.line]);
          const fullStates = enumerateFixtureGrokStates(fullEntries, spec.stem, disabledSet);

          for (const expectedTarget of expectedTargets) {
            const afterOffEntries = removeFixtureCommand(fullEntries, expectedTarget.cmd);
            const afterOffStates = enumerateFixtureGrokStates(afterOffEntries, spec.stem, disabledSet);

            {
              const { home, write, engine } = openFixture(t, `packdeck-compat-2g-off-${spec.stem}-`);
              const fullPath = path.join(home, spec.rel);
              write(spec.rel, docText);
              write(".grok/disabled-hooks", `${dis.line}\n`);
              const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
              assert.deepEqual(hooks.map((h) => h.command), expectedTargets.map((x) => x.cmd));
              const target = hooks.find((h) => h.command === expectedTarget.cmd)!;
              const baseline = independentGrokHooks(home);

              let survivingChanged = false;
              for (const [cmd, beforeState] of fullStates) {
                if (cmd === expectedTarget.cmd) continue;
                const afterState = afterOffStates.get(cmd);
                assert.ok(afterState, `surviving command ${cmd} missing from fixture after removal`);
                if (beforeState.disabled !== afterState.disabled) survivingChanged = true;
              }
              const targetWasDisabled = fullStates.get(expectedTarget.cmd)?.disabled ?? false;

              if (survivingChanged) {
                assert.throws(
                  () => engine.toggleHook(target.id, false),
                  (err: Error) => err.message.includes(dis.line) && /shift/.test(err.message),
                  `${spec.rel} off [${k0},${k1}] dis=${dis.line} target=${expectedTarget.cmd}`,
                );
                assert.equal(fs.readFileSync(fullPath, "utf8"), docText);
                assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(baseline));
                assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(baseline));
              } else {
                engine.toggleHook(target.id, false);
                const mid = independentGrokHooks(home);
                assert.deepEqual(
                  disabledTargets(mid),
                  targetWasDisabled ? [] : disabledTargets(baseline),
                  `${spec.rel} off [${k0},${k1}] mid disabled`,
                );
                assert.deepEqual(
                  activeTargets(mid),
                  expectedTarget.flat || targetWasDisabled
                    ? activeTargets(baseline)
                    : activeTargets(baseline).filter((item) => !item.endsWith(`|${expectedTarget.cmd}`)),
                  `${spec.rel} off [${k0},${k1}] mid active`,
                );
                engine.toggleHook(target.id, true);
                assert.equal(fs.readFileSync(fullPath, "utf8"), docText);
                assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(baseline));
                assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(baseline));
              }
            }

            {
              const { home, homes, write, engine } = openFixture(t, `packdeck-compat-2g-on-${spec.stem}-`);
              const fullPath = path.join(home, spec.rel);
              write(spec.rel, docText);
              const hooks = engine.hooks().filter((h) => h.sourceFile === fullPath);
              assert.deepEqual(hooks.map((h) => h.command), expectedTargets.map((x) => x.cmd));
              const target = hooks.find((h) => h.command === expectedTarget.cmd)!;
              engine.toggleHook(target.id, false);
              const beforeRestore = fs.readFileSync(fullPath, "utf8");
              write(".grok/disabled-hooks", `${dis.line}\n`);
              const baseline = independentGrokHooks(home);

              let survivingChanged = false;
              for (const [cmd, beforeState] of afterOffStates) {
                const afterState = fullStates.get(cmd);
                assert.ok(afterState, `surviving command ${cmd} missing from full fixture`);
                if (beforeState.disabled !== afterState.disabled) survivingChanged = true;
              }
              const restoredLandsDisabled = fullStates.get(expectedTarget.cmd)?.disabled ?? false;

              if (survivingChanged) {
                assert.throws(
                  () => engine.toggleHook(target.id, true),
                  (err: Error) => err.message.includes(dis.line) && /shift/.test(err.message),
                  `${spec.rel} on [${k0},${k1}] dis=${dis.line} target=${expectedTarget.cmd}`,
                );
                assert.equal(fs.readFileSync(fullPath, "utf8"), beforeRestore);
                assert.equal(loadStashedHooks(homes.packdeck).length, 1);
                assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(baseline));
                assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(baseline));
              } else if (restoredLandsDisabled) {
                assert.throws(
                  () => engine.toggleHook(target.id, true),
                  (err: Error) => err.message.includes(dis.line) && /keep the restored hook disabled/.test(err.message),
                  `${spec.rel} on shadowed [${k0},${k1}] dis=${dis.line} target=${expectedTarget.cmd}`,
                );
                assert.equal(fs.readFileSync(fullPath, "utf8"), beforeRestore);
                assert.equal(loadStashedHooks(homes.packdeck).length, 1);
              } else {
                engine.toggleHook(target.id, true);
                assert.equal(fs.readFileSync(fullPath, "utf8"), docText);
                assert.equal(loadStashedHooks(homes.packdeck).length, 0);
                const end = independentGrokHooks(home);
                assert.deepEqual(disabledTargets(end), [`${spec.source}|pre_tool_use|${dis.cmd}`]);
              }
            }
          }
        }
      }
    }
  }
});

test("example: custom CLAUDE_CONFIG_DIR, shared-line collision, mixed native-Grok batch restore, linked Grok readers, late disabled-hooks/config.toml changes, TOML compat key boundaries, compat toggles, allow_managed_hooks_only, unreadable disabled-hooks, mixed spellings, ~/.grok/hooks flat entry, and CLI exit behavior", async (t) => {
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

  // With an empty custom CLAUDE_CONFIG_DIR or PACKDECK_CURSOR_HOME, native collision checks must still inspect
  // ~/.claude and ~/.cursor under the user's home so a shared line in ~/.grok/disabled-hooks cannot be removed.
  for (const [envVar, customRel, grokRel, compatRel, stem] of [
    ["CLAUDE_CONFIG_DIR", "empty-claude", ".grok/hooks/settings.json", ".claude/settings.json", "settings"],
    ["CLAUDE_CONFIG_DIR", "empty-claude", ".grok/hooks/settings.local.json", ".claude/settings.local.json", "settings.local"],
    ["PACKDECK_CURSOR_HOME", "empty-cursor", ".grok/hooks/hooks.json", ".cursor/hooks.json", "hooks"],
  ] as const) {
    const { home, write } = openFixture(t, `packdeck-compat-shared-home-${stem}-`);
    const emptyCustom = path.join(home, customRel);
    fs.mkdirSync(emptyCustom, { recursive: true });
    process.env[envVar] = emptyCustom;
    const flatPlusGroup = `${JSON.stringify({
      hooks: {
        PreToolUse: [
          { command: "echo flat0" },
          { matcher: "Shell", hooks: [{ type: "command", command: "echo shared" }] },
        ],
      },
    }, null, 2)}\n`;
    write(grokRel, flatPlusGroup);
    write(compatRel, flatPlusGroup);
    const line = `global/${stem}:pre_tool_use[1].hooks[0]\n`;
    write(".grok/disabled-hooks", line);
    const homes = homesFromEnv(process.env, home);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
    const grokShared = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === path.join(home, grokRel) && h.command === "echo shared")!;
    assert.equal(grokShared.states[0].status, "off-external", stem);
    assert.equal(grokShared.states[0].canToggle, false, stem);
    assert.throws(() => engine.toggleHook(grokShared.id, true, "grok"), /also matches a hook in/);
    assert.equal(fs.readFileSync(path.join(home, ".grok", "disabled-hooks"), "utf8"), line);
  }

  // Late changes to ~/.grok/disabled-hooks or ~/.grok/config.toml after preflight must abort before write across
  // single switches (off and on), batch switches, and Restore.
  {
    const threeHooks = makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy", "echo guard"]);

    {
      let hookMutate: (() => void) | undefined;
      const { home, homes, write, engine } = openFixture(t, "packdeck-compat-late-off-", () => { hookMutate?.(); });
      const fullPath = path.join(home, ".claude", "settings.json");
      write(".claude/settings.json", threeHooks);
      const logId = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo log")!.id;
      hookMutate = () => write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
      assert.throws(() => engine.toggleHook(logId, false), /disabled-hooks changed while Packdeck was reading it/);
      assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);
      assert.equal(loadStashedHooks(homes.packdeck).length, 0);
    }

    {
      let hookMutate: (() => void) | undefined;
      const { home, homes, write, engine } = openFixture(t, "packdeck-compat-late-batch-", () => { hookMutate?.(); });
      const fullPath = path.join(home, ".claude", "settings.json");
      write(".claude/settings.json", threeHooks);
      const logId = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo log")!.id;
      const guardId = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo guard")!.id;
      hookMutate = () => write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
      assert.throws(() => engine.switchNamedHooks([logId, guardId], false), /disabled-hooks changed while Packdeck was reading it/);
      assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);
      assert.equal(loadStashedHooks(homes.packdeck).length, 0);
    }

    {
      let hookMutate: (() => void) | undefined;
      const { home, homes, write, engine } = openFixture(t, "packdeck-compat-late-on-", () => { hookMutate?.(); });
      const fullPath = path.join(home, ".claude", "settings.json");
      write(".claude/settings.json", threeHooks);
      const logId = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo log")!.id;
      engine.toggleHook(logId, false);
      const stashedText = fs.readFileSync(fullPath, "utf8");
      hookMutate = () => write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
      assert.throws(() => engine.toggleHook(logId, true), /disabled-hooks changed while Packdeck was reading it/);
      assert.equal(fs.readFileSync(fullPath, "utf8"), stashedText);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);

      fs.rmSync(path.join(home, ".grok", "disabled-hooks"));
      const notices = engine.restore(true);
      assert.ok(notices.some((line) => line.includes("disabled-hooks changed while Packdeck was reading it")), notices.join(" | "));
      assert.equal(fs.readFileSync(fullPath, "utf8"), stashedText);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);
    }

    {
      let hookMutate: (() => void) | undefined;
      const { home, homes, write, engine } = openFixture(t, "packdeck-compat-late-cfg-", () => { hookMutate?.(); });
      const fullPath = path.join(home, ".claude", "settings.json");
      write(".claude/settings.json", threeHooks);
      write(".grok/config.toml", "[compat.claude]\nhooks = false\n");
      write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
      const logId = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo log")!.id;
      hookMutate = () => write(".grok/config.toml", "[compat.claude]\nhooks = true\n");
      assert.throws(() => engine.toggleHook(logId, false), /config\.toml changed while Packdeck was reading it/);
      assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);
      assert.equal(loadStashedHooks(homes.packdeck).length, 0);
    }
  }

  // TOML key boundaries: quoted dots are single keys and must not disable the guard; valid inline dotted keys must work.
  for (const nonOptOut of [
    '["compat.claude"]\nhooks = false\n',
    '[compat]\n"claude.hooks" = false\n',
    'compat = { "claude.hooks" = false }\n',
  ]) {
    const { home, write, engine } = openFixture(t, "packdeck-compat-toml-quoted-");
    const fullPath = path.join(home, ".claude", "settings.json");
    write(".claude/settings.json", twoHooks);
    write(".grok/config.toml", nonOptOut);
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
    const first = engine.hooks().find((h) => h.sourceFile === fullPath && h.command === "echo first")!;
    assert.throws(() => engine.toggleHook(first.id, false), /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*shift/, nonOptOut);
    assert.equal(fs.readFileSync(fullPath, "utf8"), twoHooks);
  }

  for (const configToml of [
    "[compat.claude]\nhooks = false\n",
    "[compat.claude]\nenabled = false\n",
    "compat = { claude = { hooks = false } }\n",
    "compat = { claude.hooks = false }\n",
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

  for (const configToml of [
    "[compat.cursor]\nhooks = false\n",
    "[compat.cursor]\nenabled = false\n",
    "compat = { cursor.hooks = false }\n",
  ]) {
    const { home, write, engine } = openFixture(t, "packdeck-compat-cursor-off-");
    write(".cursor/hooks.json", twoHooks);
    write(".grok/config.toml", configToml);
    write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\n");
    const cursorFirst = engine.hooks().find((h) => h.sourceFile === path.join(home, ".cursor", "hooks.json") && h.command === "echo first")!;
    engine.toggleHook(cursorFirst.id, false);
    engine.toggleHook(cursorFirst.id, true);
    assert.equal(fs.readFileSync(path.join(home, ".cursor", "hooks.json"), "utf8"), twoHooks);
  }

  // Grok Build 2.0.15 still runs compat hooks when allow_managed_hooks_only = true in ~/.grok/config.toml.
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

    const grokHooks = engine.hooks().filter((h) => h.sourceFile === grokPath);
    assert.equal(grokHooks.find((h) => h.command === "echo g2h2")!.states[0].status, "off-external");
    assert.throws(() => engine.toggleHook(grokHooks.find((h) => h.command === "echo flat1")!.id, false), /global\/mine:pre_tool_use\[2\]\.hooks\[2\].*shift/);
  }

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

    for (const pair of [[byCmd.get("echo ptu")!, byCmd.get("echo bse")!], [byCmd.get("echo bse")!, byCmd.get("echo ptu")!]]) {
      engine.switchNamedHooks(pair, false);
      engine.switchNamedHooks(pair, true);
      assert.equal(fs.readFileSync(fullPath, "utf8"), original);
    }

    fs.rmSync(path.join(home, ".grok", "disabled-hooks"));
    engine.toggleHook(byCmd.get("echo ptu")!, false);
    const mid = fs.readFileSync(fullPath, "utf8");
    write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
    assert.throws(() => engine.toggleHook(byCmd.get("echo ptu")!, true), /pre_tool_use\[0\]\.hooks\[0\].*shift off echo bse/);
    assert.equal(fs.readFileSync(fullPath, "utf8"), mid);
  }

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
    assert.equal(refusedSingle.status, 4);
    assert.equal(refusedSingle.stdout, "");
    assert.match(refusedSingle.stderr, /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*shift off echo noisy and onto echo guard/);
    assert.match(refusedSingle.stderr, /leave it in .* to keep the disabled hook off in Grok Build, or remove it first only if you want/);
    assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);

    const refusedBatch = await packdeck("hooks", "off", logId, guardId);
    assert.equal(refusedBatch.status, 4);
    assert.equal(refusedBatch.stdout, "");
    assert.ok(refusedBatch.stderr.includes(logId) && !refusedBatch.stderr.includes(guardId));
    assert.match(refusedBatch.stderr, /nothing was switched$/);
    assert.equal(fs.readFileSync(fullPath, "utf8"), threeHooks);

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

  // Restoring Claude A moves B back onto slot 1, so enabling native Grok Y (slot 1) in the same batch collides.
  {
    const claudeAB = makeGroupJson(COMPAT_FILES[0], ["echo claudeA", "echo claudeB"]);
    const grokXY = makeGroupJson(COMPAT_FILES[0], ["echo grokX", "echo grokY"]);
    const disBoth = "global/settings:pre_tool_use[0].hooks[0]\nglobal/settings:pre_tool_use[0].hooks[1]\n";
    for (const order of ["claude-first", "grok-first"] as const) {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-mixed-native-${order}-`);
      const claudePath = path.join(home, ".claude", "settings.json");
      const grokPath = path.join(home, ".grok", "hooks", "settings.json");
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      write(".claude/settings.json", claudeAB);
      write(".grok/hooks/settings.json", grokXY);
      write(".grok/disabled-hooks", disBoth);

      const all = engine.hooks();
      const idA = all.find((h) => h.sourceFile === claudePath && h.command === "echo claudeA")!.id;
      const idY = all.find((h) => h.sourceFile === grokPath && h.command === "echo grokY")!.id;
      engine.toggleHook(idA, false);
      const claudeMid = fs.readFileSync(claudePath, "utf8");
      const stashMid = loadStashedHooks(homes.packdeck);
      assert.equal(stashMid.length, 1);
      const grokMid = independentGrokHooks(home);

      const batchIds = order === "claude-first" ? [idA, idY] : [idY, idA];
      assert.throws(
        () => engine.switchNamedHooks(batchIds, true),
        (err: Error) =>
          err.message.includes(idY) &&
          err.message.includes("global/settings:pre_tool_use[0].hooks[1]") &&
          err.message.includes("also matches a hook in") &&
          err.message.endsWith("nothing was switched"),
        order,
      );
      assert.equal(fs.readFileSync(claudePath, "utf8"), claudeMid, order);
      assert.equal(fs.readFileSync(grokPath, "utf8"), grokXY, order);
      assert.equal(fs.readFileSync(disabledPath, "utf8"), disBoth, order);
      assert.deepEqual(loadStashedHooks(homes.packdeck), stashMid, order);
      assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(grokMid), order);
      assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(grokMid), order);
    }

    for (const order of ["claude-first", "grok-first"] as const) {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-mixed-sole-${order}-`);
      const claudePath = path.join(home, ".claude", "settings.json");
      const grokPath = path.join(home, ".grok", "hooks", "settings.json");
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      const soleA = `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo soleA" }] }] } }, null, 2)}\n`;
      const soleX = `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo soleX" }] }] } }, null, 2)}\n`;
      const dis0 = "global/settings:pre_tool_use[0].hooks[0]\n";
      write(".claude/other.txt", "keep\n");
      write(".claude/settings.json", soleA);
      write(".grok/hooks/settings.json", soleX);
      write(".grok/disabled-hooks", dis0);

      const all = engine.hooks();
      const idA = all.find((h) => h.sourceFile === claudePath && h.command === "echo soleA")!.id;
      const idX = all.find((h) => h.sourceFile === grokPath && h.command === "echo soleX")!.id;
      engine.toggleHook(idA, false);
      if (order === "grok-first") fs.rmSync(claudePath);
      const claudeMid = fs.existsSync(claudePath) ? fs.readFileSync(claudePath, "utf8") : null;
      const stashMid = loadStashedHooks(homes.packdeck);

      assert.throws(
        () => engine.switchNamedHooks(order === "claude-first" ? [idA, idX] : [idX, idA], true),
        (err: Error) =>
          err.message.includes(idX) &&
          err.message.includes("global/settings:pre_tool_use[0].hooks[0]") &&
          err.message.includes("also matches a hook in") &&
          err.message.endsWith("nothing was switched"),
        order,
      );
      assert.equal(fs.existsSync(claudePath) ? fs.readFileSync(claudePath, "utf8") : null, claudeMid, order);
      assert.equal(fs.readFileSync(disabledPath, "utf8"), dis0, order);
      assert.deepEqual(loadStashedHooks(homes.packdeck), stashMid, order);
    }

    {
      let onWrite: ((file: string) => void) | undefined;
      const { home, write, engine } = openFixture(t, "packdeck-compat-native-late-single-", (file) => { onWrite?.(file); });
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claudeB"]));
      write(".grok/hooks/settings.json", grokXY);
      write(".grok/disabled-hooks", disBoth);
      const idY = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo grokY")!.id;
      onWrite = (file) => {
        if (file === disabledPath) write(".claude/settings.json", claudeAB);
      };
      assert.throws(() => engine.toggleHook(idY, true, "grok"), /also matches a hook in/);
      assert.equal(fs.readFileSync(disabledPath, "utf8"), disBoth);
    }

    {
      let onWrite: ((file: string) => void) | undefined;
      const { home, write, engine } = openFixture(t, "packdeck-compat-native-late-compat-", (file) => { onWrite?.(file); });
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      write(".claude/settings.json", claudeAB);
      write(".grok/hooks/settings.json", grokXY);
      write(".grok/config.toml", "[compat.claude]\nhooks = false\n");
      write(".grok/disabled-hooks", disBoth);
      const idY = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo grokY")!.id;
      onWrite = (file) => {
        if (file === disabledPath) write(".grok/config.toml", "[compat.claude]\nhooks = true\n");
      };
      assert.throws(() => engine.toggleHook(idY, true, "grok"), /also matches a hook in/);
      assert.equal(fs.readFileSync(disabledPath, "utf8"), disBoth);
    }

    {
      let onWrite: ((file: string) => void) | undefined;
      const { home, homes, write, engine } = openFixture(t, "packdeck-compat-native-late-batch-", (file) => { onWrite?.(file); });
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      const codexPath = path.join(home, ".codex", "hooks.json");
      const codexDoc = makeGroupJson(COMPAT_FILES[2], ["echo codex0", "echo codex1"]);
      write(".codex/hooks.json", codexDoc);
      write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claudeB"]));
      write(".grok/hooks/settings.json", grokXY);
      write(".grok/disabled-hooks", disBoth);
      const codex0 = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex0")!.id;
      engine.toggleHook(codex0, false);
      const codexMid = fs.readFileSync(codexPath, "utf8");
      const stashMid = loadStashedHooks(homes.packdeck);
      const idY = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo grokY")!.id;
      onWrite = (file) => {
        if (file === disabledPath) write(".claude/settings.json", claudeAB);
      };
      assert.throws(() => engine.switchNamedHooks([codex0, idY], true), /also matches a hook in/);
      assert.equal(fs.readFileSync(disabledPath, "utf8"), disBoth);
      assert.equal(fs.readFileSync(codexPath, "utf8"), codexMid);
      assert.deepEqual(loadStashedHooks(homes.packdeck), stashMid);
    }

    {
      const { home, write, engine } = openFixture(t, "packdeck-compat-native-staging-");
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claudeB"]));
      write(".grok/hooks/settings.json", grokXY);
      write(".grok/disabled-hooks", disBoth);
      const idY = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo grokY")!.id;
      const origEnsure = settingsAclOps.ensurePrivateStaging;
      let mutatedDuringStaging = false;
      settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
        if (sourceFile === disabledPath && !mutatedDuringStaging) {
          mutatedDuringStaging = true;
          write(".claude/settings.json", claudeAB);
        }
        return origEnsure(sourceFile, target, identity, links);
      };
      try {
        assert.throws(() => engine.toggleHook(idY, true, "grok"), /also matches a hook in/);
      } finally {
        settingsAclOps.ensurePrivateStaging = origEnsure;
      }
      assert.equal(mutatedDuringStaging, true);
      assert.equal(fs.readFileSync(disabledPath, "utf8"), disBoth);
    }

    {
      const { home, homes, write, engine } = openFixture(t, "packdeck-compat-native-rollback-");
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      const statePath = path.join(homes.packdeck, "state.json");
      write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claudeB"]));
      write(".grok/hooks/settings.json", grokXY);
      write(".grok/disabled-hooks", disBoth);
      const idY = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo grokY")!.id;
      const origRename = fs.renameSync;
      let failedStateSave = false;
      t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
        if (path.resolve(String(newPath)) === path.resolve(statePath) && !failedStateSave) {
          failedStateSave = true;
          write(".claude/settings.json", claudeAB);
          throw new Error("simulated state.json failure");
        }
        return origRename(oldPath, newPath);
      });
      try {
        assert.throws(
          () => engine.toggleHook(idY, true, "grok"),
          (err: Error) =>
            err.message.includes("simulated state.json failure") &&
            !err.message.includes("could not be fully rolled back") &&
            !err.message.includes("also matches a hook in"),
        );
      } finally {
        t.mock.restoreAll();
      }
      assert.equal(failedStateSave, true);
      assert.equal(fs.readFileSync(disabledPath, "utf8"), disBoth);
    }

    for (const [label, cmds] of [
      ["distinct", ["echo A", "echo B", "echo C"]],
      ["duplicate", ["echo dup", "echo dup", "echo dup"]],
    ] as const) {
      const doc3 = makeGroupJson(COMPAT_FILES[0], cmds);
      const dis3 = [
        "global/linked:pre_tool_use[0].hooks[0]",
        "global/linked:pre_tool_use[0].hooks[1]",
        "global/linked:pre_tool_use[0].hooks[2]",
      ].join("\n") + "\n";

      for (const order of ["claude-first", "grok-first"] as const) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-slot-id-${label}-${order}-`);
        const claudePath = path.join(home, ".claude", "settings.json");
        const linkedPath = path.join(home, ".grok", "hooks", "linked.json");
        const disabledPath = path.join(home, ".grok", "disabled-hooks");
        write(".claude/settings.json", doc3);
        fs.mkdirSync(path.dirname(linkedPath), { recursive: true });
        fs.symlinkSync(claudePath, linkedPath);
        write(".grok/disabled-hooks", dis3);

        const idA = engine.hooks().filter((h) => h.sourceFile === claudePath)[0].id;
        engine.toggleHook(idA, false);
        const claudeMid = fs.readFileSync(claudePath, "utf8");
        const stashMid = loadStashedHooks(homes.packdeck);
        const grokMid = independentGrokHooks(home);
        const linkedHooks = engine.hooks({ harness: "grok" }).filter((h) => h.sourceFile === linkedPath);
        assert.equal(linkedHooks.length, 2, `${label}-${order}`);
        const idC = linkedHooks[1].id;

        assert.throws(
          () => engine.switchNamedHooks(order === "claude-first" ? [idA, idC] : [idC, idA], true),
          (err: Error) =>
            err.message.includes(idC) &&
            err.message.includes("global/linked:pre_tool_use[0].hooks[1]") &&
            err.message.endsWith("nothing was switched"),
          `${label}-${order}`,
        );
        assert.equal(fs.readFileSync(claudePath, "utf8"), claudeMid, `${label}-${order}`);
        assert.equal(fs.readFileSync(disabledPath, "utf8"), dis3, `${label}-${order}`);
        assert.deepEqual(loadStashedHooks(homes.packdeck), stashMid, `${label}-${order}`);
        assert.deepEqual(activeTargets(independentGrokHooks(home)), activeTargets(grokMid), `${label}-${order}`);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), disabledTargets(grokMid), `${label}-${order}`);
      }
    }

    for (const stage of ["beforeWrite", "ensurePrivateStaging"] as const) {
      let onWrite: ((file: string) => void) | undefined;
      const { home, write, engine } = openFixture(t, `packdeck-compat-slot-late-${stage}-`, (file) => { onWrite?.(file); });
      const claudePath = path.join(home, ".claude", "settings.json");
      const linkedPath = path.join(home, ".grok", "hooks", "linked.json");
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      const docBC = makeGroupJson(COMPAT_FILES[0], ["echo B", "echo C"]);
      const docABC = makeGroupJson(COMPAT_FILES[0], ["echo A", "echo B", "echo C"]);
      const dis3 = [
        "global/linked:pre_tool_use[0].hooks[0]",
        "global/linked:pre_tool_use[0].hooks[1]",
        "global/linked:pre_tool_use[0].hooks[2]",
      ].join("\n") + "\n";
      write(".claude/settings.json", docBC);
      fs.mkdirSync(path.dirname(linkedPath), { recursive: true });
      fs.symlinkSync(claudePath, linkedPath);
      write(".grok/disabled-hooks", dis3);
      const idC = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === linkedPath && h.command === "echo C")!.id;
      const origEnsure = settingsAclOps.ensurePrivateStaging;
      let mutated = false;
      if (stage === "beforeWrite") {
        onWrite = (file) => {
          if (file === disabledPath && !mutated) {
            mutated = true;
            write(".claude/settings.json", docABC);
          }
        };
      } else {
        settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
          if (sourceFile === disabledPath && !mutated) {
            mutated = true;
            write(".claude/settings.json", docABC);
          }
          return origEnsure(sourceFile, target, identity, links);
        };
      }
      try {
        assert.throws(() => engine.toggleHook(idC, true, "grok"), /changed while Packdeck was preparing|now matches/);
      } finally {
        settingsAclOps.ensurePrivateStaging = origEnsure;
      }
      assert.equal(mutated, true, stage);
      assert.equal(fs.readFileSync(disabledPath, "utf8"), dis3, stage);
    }
  }

  // Grok Build 2.0.15 probes 02, 05, 07, 08, 09, 10, 12: Grok loads only the first enabled path per canonical file
  // (~/.grok/hooks/*.json sorted, ~/.claude/settings.json, ~/.claude/settings.local.json, ~/.cursor/hooks.json).
  {
    const threeHooks = makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy", "echo guard"]);

    {
      const { home, homes, write, engine } = openFixture(t, "packdeck-compat-link-cursor-to-claude-");
      const claudePath = path.join(home, ".claude", "settings.json");
      write(".claude/settings.json", threeHooks);
      fs.symlinkSync(claudePath, path.join(home, ".cursor", "hooks.json"));
      write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\n");

      const claudeHooks = engine.hooks().filter((h) => h.sourceFile === claudePath);
      const logId = claudeHooks.find((h) => h.command === "echo log")!.id;
      const guardId = claudeHooks.find((h) => h.command === "echo guard")!.id;

      assert.deepEqual(disabledTargets(independentGrokHooks(home)), []);
      engine.toggleHook(logId, false);
      assert.deepEqual(activeTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo guard", "claude:settings.json|pre_tool_use|echo noisy"]);
      engine.toggleHook(logId, true);
      assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);

      write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
      assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
      assert.throws(
        () => engine.toggleHook(logId, false),
        /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*shift off echo noisy and onto echo guard/,
      );

      write(".grok/config.toml", "[compat.claude]\nhooks = false\n");
      write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\n");
      assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["cursor:hooks.json|pre_tool_use|echo noisy"]);
      assert.throws(
        () => engine.toggleHook(logId, false),
        /global\/hooks:pre_tool_use\[0\]\.hooks\[1\].*shift off echo noisy and onto echo guard/,
      );
      assert.throws(
        () => engine.switchNamedHooks([logId, guardId], false),
        (err: Error) =>
          err.message.includes("global/hooks:pre_tool_use[0].hooks[1]") &&
          err.message.includes(logId) &&
          !err.message.includes(guardId) &&
          err.message.endsWith("nothing was switched"),
      );
      assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);
      assert.equal(loadStashedHooks(homes.packdeck).length, 0);

      fs.rmSync(path.join(home, ".grok", "disabled-hooks"));
      engine.toggleHook(logId, false);
      const midText = fs.readFileSync(claudePath, "utf8");
      write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[2]\n");
      assert.throws(() => engine.toggleHook(logId, true), /global\/hooks:pre_tool_use\[0\]\.hooks\[2\].*shift onto echo guard/);
      assert.throws(() => engine.switchNamedHooks([logId], true), /global\/hooks:pre_tool_use\[0\]\.hooks\[2\].*nothing was switched$/);
      const notices = engine.restore(true);
      assert.ok(notices.some((line) => line.includes("global/hooks:pre_tool_use[0].hooks[2]") && line.includes("echo guard")), notices.join(" | "));
      assert.equal(fs.readFileSync(claudePath, "utf8"), midText);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);

      write(".grok/config.toml", "[compat.claude]\nhooks = false\n[compat.cursor]\nhooks = false\n");
      engine.toggleHook(logId, true);
      assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);

      write(".grok/config.toml", "[compat.claude]\nhooks = false\n");
      const twoDoc = makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]);
      write(".claude/settings.json", twoDoc);
      write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\n");
      const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
      engine.toggleHook(noisyId, false);
      assert.equal(loadStashedHooks(homes.packdeck)[0].grokDisabledLine, "global/hooks:pre_tool_use[0].hooks[1]");
      const stashedTwoText = fs.readFileSync(claudePath, "utf8");

      write(".grok/config.toml", "[compat.claude]\nhooks = true\n");
      assert.throws(
        () => engine.toggleHook(noisyId, true),
        /global\/hooks:pre_tool_use\[0\]\.hooks\[1\].*global\/settings:pre_tool_use\[0\]\.hooks\[1\]/,
      );
      assert.throws(
        () => engine.switchNamedHooks([noisyId], true),
        (err: Error) =>
          err.message.includes("global/hooks:pre_tool_use[0].hooks[1]") &&
          err.message.includes("global/settings:pre_tool_use[0].hooks[1]") &&
          err.message.endsWith("nothing was switched"),
      );
      const readerChangeNotices = engine.restore(true);
      assert.ok(
        readerChangeNotices.some(
          (line) => line.includes("global/hooks:pre_tool_use[0].hooks[1]") && line.includes("global/settings:pre_tool_use[0].hooks[1]"),
        ),
        readerChangeNotices.join(" | "),
      );
      assert.equal(fs.readFileSync(claudePath, "utf8"), stashedTwoText);
      assert.equal(loadStashedHooks(homes.packdeck).length, 1);

      write(".grok/config.toml", "[compat.claude]\nhooks = false\n");
      write(".claude/settings.json", `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
      assert.throws(() => engine.toggleHook(noisyId, true), /global\/hooks:pre_tool_use\[0\]\.hooks\[1\].*global\/hooks:pre_tool_use\[0\]\.hooks\[0\]/);
    }

    {
      const { home, write, engine } = openFixture(t, "packdeck-compat-col-effective-");
      const claudePath = path.join(home, ".claude", "settings.json");
      const grokHooksPath = path.join(home, ".grok", "hooks", "hooks.json");
      const singleDoc = makeGroupJson(COMPAT_FILES[2], ["echo only"]);
      write(".claude/settings.json", singleDoc);
      fs.symlinkSync(claudePath, path.join(home, ".cursor", "hooks.json"));
      write(".grok/hooks/hooks.json", singleDoc);
      write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[0]\n");

      const grokOnly = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === grokHooksPath)!;
      assert.equal(grokOnly.states[0].canToggle, true);

      write(".grok/config.toml", "[compat.claude]\nhooks = false\n");
      const grokBlocked = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === grokHooksPath)!;
      assert.equal(grokBlocked.states[0].canToggle, false);
      assert.throws(() => engine.toggleHook(grokBlocked.id, true, "grok"), /also matches a hook in/);

      fs.rmSync(path.join(home, ".grok", "config.toml"));
      engine.toggleHook(grokOnly.id, true, "grok");
      assert.equal(fs.readFileSync(path.join(home, ".grok", "disabled-hooks"), "utf8").trim(), "");
    }

    for (const caseSpec of [
      {
        name: "claude-to-cursor",
        plainRel: ".cursor/hooks.json",
        linkRel: ".claude/settings.json",
        disLine: "global/settings:pre_tool_use[0].hooks[1]",
        configToml: undefined,
      },
      {
        name: "cursor-to-codex",
        plainRel: ".codex/hooks.json",
        linkRel: ".cursor/hooks.json",
        disLine: "global/hooks:pre_tool_use[0].hooks[1]",
        configToml: undefined,
      },
      {
        name: "grok-hooks-to-claude",
        plainRel: ".claude/settings.json",
        linkRel: ".grok/hooks/linked.json",
        disLine: "global/linked:pre_tool_use[0].hooks[1]",
        configToml: "[compat.claude]\nhooks = false\n",
      },
    ] as const) {
      const { home, write, engine } = openFixture(t, `packdeck-compat-link-${caseSpec.name}-`);
      const plainPath = path.join(home, caseSpec.plainRel);
      const linkPath = path.join(home, caseSpec.linkRel);
      write(caseSpec.plainRel, threeHooks);
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      fs.symlinkSync(plainPath, linkPath);
      if (caseSpec.configToml) write(".grok/config.toml", caseSpec.configToml);
      write(".grok/disabled-hooks", `${caseSpec.disLine}\n`);
      const logId = engine.hooks().find((h) => h.sourceFile === plainPath && h.command === "echo log")!.id;
      assert.throws(
        () => engine.toggleHook(logId, false),
        (err: Error) => err.message.includes(caseSpec.disLine) && err.message.includes("shift off echo noisy and onto echo guard"),
        caseSpec.name,
      );
      assert.equal(fs.readFileSync(plainPath, "utf8"), threeHooks, caseSpec.name);
    }

    {
      let hookMutate: (() => void) | undefined;
      const { home, homes, write, engine } = openFixture(t, "packdeck-compat-link-late-", () => { hookMutate?.(); });
      const claudePath = path.join(home, ".claude", "settings.json");
      write(".claude/settings.json", threeHooks);
      const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
      hookMutate = () => {
        fs.mkdirSync(path.join(home, ".grok", "hooks"), { recursive: true });
        fs.symlinkSync(claudePath, path.join(home, ".grok", "hooks", "linked.json"));
      };
      assert.throws(() => engine.toggleHook(logId, false), /readers changed while Packdeck was reading it/);
      assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);
      assert.equal(loadStashedHooks(homes.packdeck).length, 0);
    }

    // Relative symlink containing "hop/..": the OS follows hop before "..", unlike syntactic path resolution.
    {
      const { home, write, engine } = openFixture(t, "packdeck-compat-link-hop-dotdot-");
      const claudePath = path.join(home, ".claude", "settings.json");
      const dirPath = path.join(home, "dir");
      const hooksDir = path.join(home, ".grok", "hooks");
      fs.mkdirSync(dirPath, { recursive: true });
      fs.mkdirSync(hooksDir, { recursive: true });
      write(".claude/other.txt", "keep\n");
      write(".claude/settings.json", threeHooks);
      fs.symlinkSync(dirPath, path.join(hooksDir, "hop"));
      fs.symlinkSync("hop/../.claude/settings.json", path.join(hooksDir, "linked.json"));
      write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[1]\n");

      assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["grok:linked.json|pre_tool_use|echo noisy"]);
      const claudeHooks = engine.hooks().filter((h) => h.sourceFile === claudePath);
      const logId = claudeHooks.find((h) => h.command === "echo log")!.id;
      const guardId = claudeHooks.find((h) => h.command === "echo guard")!.id;
      assert.throws(
        () => engine.toggleHook(logId, false),
        /global\/linked:pre_tool_use\[0\]\.hooks\[1\].*shift off echo noisy and onto echo guard/,
      );
      assert.throws(
        () => engine.switchNamedHooks([logId, guardId], false),
        (err: Error) => err.message.includes("global/linked:pre_tool_use[0].hooks[1]") && err.message.includes(logId) && !err.message.includes(guardId),
      );
      assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);

      const soleNoisy = makeGroupJson(COMPAT_FILES[0], ["echo noisy"]);
      write(".claude/settings.json", soleNoisy);
      fs.rmSync(path.join(home, ".grok", "disabled-hooks"));
      const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
      engine.toggleHook(noisyId, false);
      fs.rmSync(claudePath);
      write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[0]\n");
      assert.throws(() => engine.toggleHook(noisyId, true), /global\/linked:pre_tool_use\[0\]\.hooks\[0\].*keep the restored hook disabled/);
      assert.equal(fs.existsSync(claudePath), false);
      fs.rmSync(path.join(home, ".grok", "disabled-hooks"));
      engine.toggleHook(noisyId, true);
      assert.deepEqual(activeTargets(independentGrokHooks(home)), ["grok:linked.json|pre_tool_use|echo noisy"]);
    }

    // Unreadable ~/.grok/config.toml (Probe 09) and unreadable ~/.grok/hooks must refuse rather than guess a reader.
    {
      const { home, write, engine } = openFixture(t, "packdeck-compat-uncertain-cfg-");
      const claudePath = path.join(home, ".claude", "settings.json");
      const grokHooksPath = path.join(home, ".grok", "hooks", "hooks.json");
      write(".claude/settings.json", threeHooks);
      fs.symlinkSync(claudePath, path.join(home, ".cursor", "hooks.json"));
      write(".grok/hooks/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo only"]));
      fs.mkdirSync(path.join(home, ".grok", "config.toml"));
      write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\nglobal/hooks:pre_tool_use[0].hooks[0]\n");

      const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
      assert.throws(() => engine.toggleHook(logId, false), /config\.toml.*cannot tell which Grok Build reader/);
      assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);

      const grokHook = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === grokHooksPath)!;
      assert.equal(grokHook.states[0].canToggle, false);
      assert.throws(() => engine.toggleHook(grokHook.id, true, "grok"), /config\.toml.*also matches a hook in/);
    }

    {
      let onWrite: ((file: string) => void) | undefined;
      const { home, write, engine } = openFixture(t, "packdeck-compat-uncertain-late-cfg-", (file) => { onWrite?.(file); });
      const claudePath = path.join(home, ".claude", "settings.json");
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      const grokHooksPath = path.join(home, ".grok", "hooks", "hooks.json");
      write(".claude/settings.json", threeHooks);
      fs.symlinkSync(claudePath, path.join(home, ".cursor", "hooks.json"));
      write(".grok/hooks/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo only"]));
      write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\nglobal/hooks:pre_tool_use[0].hooks[0]\n");

      const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
      onWrite = () => { fs.mkdirSync(path.join(home, ".grok", "config.toml")); };
      assert.throws(() => engine.toggleHook(logId, false), /config\.toml.*cannot tell which Grok Build reader/);
      assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);

      fs.rmSync(path.join(home, ".grok", "config.toml"), { recursive: true });
      const grokHook = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === grokHooksPath)!;
      assert.equal(grokHook.states[0].canToggle, true);
      onWrite = (file) => {
        if (file === disabledPath) fs.mkdirSync(path.join(home, ".grok", "config.toml"));
      };
      assert.throws(() => engine.toggleHook(grokHook.id, true, "grok"), /config\.toml.*also matches a hook in/);
      assert.equal(fs.readFileSync(disabledPath, "utf8"), "global/hooks:pre_tool_use[0].hooks[1]\nglobal/hooks:pre_tool_use[0].hooks[0]\n");
    }

    if (process.platform !== "win32") {
      const { home, write, engine } = openFixture(t, "packdeck-compat-uncertain-hooksdir-");
      const claudePath = path.join(home, ".claude", "settings.json");
      const hooksDir = path.join(home, ".grok", "hooks");
      write(".claude/settings.json", threeHooks);
      fs.symlinkSync(hooksDir, hooksDir);
      write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[1]\n");
      const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
      try {
        assert.throws(() => engine.toggleHook(logId, false), /hooks.*could not be (read|resolved)/);
        assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);
      } finally {
        fs.unlinkSync(hooksDir);
      }

      if (process.getuid?.() !== 0) {
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync(claudePath, path.join(hooksDir, "linked.json"));
        fs.chmodSync(hooksDir, 0o000);
        try {
          assert.throws(() => engine.toggleHook(logId, false), /hooks.*could not be read/);
          assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);
        } finally {
          fs.chmodSync(hooksDir, 0o700);
        }
      }
    }

    // Linked TOML alias: config.toml -> plain unsigned requirements.toml must guard both requirements/user: and user:.
    {
      const { home, write, engine } = openFixture(t, "packdeck-compat-toml-alias-");
      const reqPath = path.join(home, ".grok", "requirements.toml");
      const reqToml = [
        "[[hooks.PreToolUse]]",
        'matcher = "Shell"',
        'hooks = [{ type = "command", command = "echo A" }, { type = "command", command = "echo B" }, { type = "command", command = "echo C" }]',
        "",
      ].join("\n");
      write(".grok/requirements.toml", reqToml);
      fs.symlinkSync(reqPath, path.join(home, ".grok", "config.toml"));
      const idA = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === reqPath && h.command === "echo A")!.id;

      for (const disLine of ["requirements/user:pre_tool_use[0].hooks[1]", "user:pre_tool_use[0].hooks[1]"]) {
        write(".grok/disabled-hooks", `${disLine}\n`);
        assert.throws(
          () => engine.toggleHook(idA, false, "grok"),
          (err: Error) => err.message.includes(disLine) && err.message.includes("shift"),
          disLine,
        );
        assert.throws(
          () => engine.switchNamedHooks([idA], false, "grok"),
          (err: Error) => err.message.includes(disLine) && err.message.endsWith("nothing was switched"),
          disLine,
        );
        assert.equal(fs.readFileSync(reqPath, "utf8"), reqToml, disLine);
      }
    }

    if (process.platform !== "win32") {
      const { home, write, engine } = openFixture(t, "packdeck-compat-colon-stem-");
      const colonRel = ".grok/hooks/team:local.json";
      const colonPath = path.join(home, colonRel);
      const disabledPath = path.join(home, ".grok", "disabled-hooks");
      const doc2 = makeGroupJson(COMPAT_FILES[0], ["echo h0", "echo h1"]);
      write(colonRel, doc2);
      write(".grok/disabled-hooks", "global/team:local:pre_tool_use[0].hooks[0]\nglobal/team:local:pre_tool_use[0].hooks[1]\n");

      const hooks = engine.hooks({ harness: "grok" }).filter((h) => h.sourceFile === colonPath);
      const h0 = hooks.find((h) => h.command === "echo h0")!;
      const h1 = hooks.find((h) => h.command === "echo h1")!;
      assert.equal(h0.states[0].canToggle, true);
      assert.equal(h1.states[0].canToggle, true);

      engine.toggleHook(h0.id, true, "grok");
      assert.equal(fs.readFileSync(disabledPath, "utf8"), "global/team:local:pre_tool_use[0].hooks[1]\n");
      engine.switchNamedHooks([h1.id], true, "grok");
      assert.equal(fs.readFileSync(disabledPath, "utf8").trim(), "");
    }

    if (process.platform !== "win32") {
      for (const cursorOff of [true, false]) {
        const { home, write, engine } = openFixture(t, `packdeck-compat-inactive-loop-${cursorOff}-`);
        const claudePath = path.join(home, ".claude", "settings.json");
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const grokSettingsPath = path.join(home, ".grok", "hooks", "settings.json");
        write(".claude/settings.json", threeHooks);
        write(".grok/hooks/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo g0", "echo g1", "echo g2", "echo g3"]));
        if (cursorOff) write(".grok/config.toml", "[compat.cursor]\nhooks = false\n");
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\nglobal/settings:pre_tool_use[0].hooks[3]\n");
        fs.symlinkSync(cursorPath, cursorPath);
        try {
          const guardId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo guard")!.id;
          engine.toggleHook(guardId, false);
          engine.toggleHook(guardId, true);
          assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);

          const grok3 = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === grokSettingsPath && h.command === "echo g3")!;
          assert.equal(grok3.states[0].canToggle, true);
          engine.toggleHook(grok3.id, true, "grok");
          assert.equal(fs.readFileSync(path.join(home, ".grok", "disabled-hooks"), "utf8"), "global/settings:pre_tool_use[0].hooks[1]\n");
        } finally {
          fs.unlinkSync(cursorPath);
        }
      }

      {
        const { home, write, engine } = openFixture(t, "packdeck-compat-inactive-claude-loop-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        write(".cursor/hooks.json", threeHooks);
        write(".grok/config.toml", "[compat.claude]\nhooks = false\n");
        write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\n");
        fs.symlinkSync(claudePath, claudePath);
        try {
          const guardId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo guard")!.id;
          engine.toggleHook(guardId, false);
          engine.toggleHook(guardId, true);
          assert.equal(fs.readFileSync(cursorPath, "utf8"), threeHooks);
        } finally {
          fs.unlinkSync(claudePath);
        }
      }
    }

    // Broken links traversing a missing directory before ".." cannot be opened by the OS and must never shadow
    // live JSON/TOML readers or hide native collisions, whether the target exists or is being created by Restore.
    if (process.platform !== "win32") {
      {
        let onWrite: (() => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-broken-gone-json-", () => { onWrite?.(); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        const disabledPath = path.join(home, ".grok", "disabled-hooks");
        fs.mkdirSync(hooksDir, { recursive: true });
        write(".claude/other.txt", "keep\n");
        write(".claude/settings.json", threeHooks);
        fs.symlinkSync("../../gone/../.claude/settings.json", path.join(hooksDir, "linked.json"));
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");

        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
        const claudeHooks = engine.hooks().filter((h) => h.sourceFile === claudePath);
        const logId = claudeHooks.find((h) => h.command === "echo log")!.id;
        const guardId = claudeHooks.find((h) => h.command === "echo guard")!.id;
        assert.throws(
          () => engine.toggleHook(logId, false),
          /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*shift off echo noisy and onto echo guard/,
        );
        assert.throws(
          () => engine.switchNamedHooks([logId, guardId], false),
          (err: Error) =>
            err.message.includes("global/settings:pre_tool_use[0].hooks[1]") &&
            err.message.includes(logId) &&
            !err.message.includes(guardId) &&
            err.message.endsWith("nothing was switched"),
        );
        assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);

        onWrite = () => { fs.mkdirSync(path.join(home, "gone"), { recursive: true }); };
        assert.throws(() => engine.toggleHook(guardId, false), /readers changed while Packdeck was reading it/);
        assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);
        onWrite = undefined;
        fs.rmSync(path.join(home, "gone"), { recursive: true });

        write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[1]\n");
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), []);
        engine.toggleHook(logId, false);
        engine.toggleHook(logId, true);
        assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);

        const soleNoisy = makeGroupJson(COMPAT_FILES[0], ["echo noisy"]);
        write(".claude/settings.json", soleNoisy);
        fs.rmSync(disabledPath);
        const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
        engine.toggleHook(noisyId, false);
        fs.rmSync(claudePath);
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
        assert.throws(() => engine.toggleHook(noisyId, true), /global\/settings:pre_tool_use\[0\]\.hooks\[0\].*keep the restored hook disabled/);
        assert.equal(fs.existsSync(claudePath), false);

        fs.rmSync(path.join(home, ".claude"), { recursive: true });
        fs.unlinkSync(path.join(hooksDir, "linked.json"));
        fs.symlinkSync("../../.claude/gone/../settings.json", path.join(hooksDir, "linked.json"));
        assert.throws(() => engine.toggleHook(noisyId, true), /global\/settings:pre_tool_use\[0\]\.hooks\[0\].*keep the restored hook disabled/);
        assert.equal(fs.existsSync(claudePath), false);

        fs.unlinkSync(path.join(hooksDir, "linked.json"));
        fs.symlinkSync("../../.claude/settings.json", path.join(hooksDir, "linked.json"));
        write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[0]\n");
        assert.throws(() => engine.toggleHook(noisyId, true), /global\/linked:pre_tool_use\[0\]\.hooks\[0\].*keep the restored hook disabled/);
        assert.equal(fs.existsSync(claudePath), false);
        assert.equal(loadStashedHooks(homes.packdeck).length, 1);
      }

      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-broken-gone-collision-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const grokSettingsPath = path.join(home, ".grok", "hooks", "settings.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        const disabledPath = path.join(home, ".grok", "disabled-hooks");
        const soleA = makeGroupJson(COMPAT_FILES[0], ["echo soleA"]);
        const soleX = makeGroupJson(COMPAT_FILES[0], ["echo soleX"]);
        write(".claude/other.txt", "keep\n");
        write(".claude/settings.json", soleA);
        write(".grok/hooks/settings.json", soleX);
        fs.symlinkSync("../../gone/../.claude/settings.json", path.join(hooksDir, "a_broken.json"));
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");

        const grokX = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === grokSettingsPath)!;
        assert.equal(grokX.states[0].canToggle, false);
        assert.throws(() => engine.toggleHook(grokX.id, true, "grok"), /also matches a hook in/);

        const claudeA = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo soleA")!;
        engine.toggleHook(claudeA.id, false);
        fs.rmSync(claudePath);
        const grokXAfterDelete = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === grokSettingsPath)!;
        assert.equal(grokXAfterDelete.states[0].canToggle, true);
        assert.throws(
          () => engine.switchNamedHooks([claudeA.id, grokXAfterDelete.id], true),
          (err: Error) =>
            err.message.includes(grokXAfterDelete.id) &&
            err.message.includes("also matches a hook in") &&
            err.message.endsWith("nothing was switched"),
        );
        assert.equal(fs.existsSync(claudePath), false);
        assert.equal(fs.readFileSync(disabledPath, "utf8"), "global/settings:pre_tool_use[0].hooks[0]\n");
        assert.equal(loadStashedHooks(homes.packdeck).length, 1);

        write(".claude/settings.json", soleA);
        fs.mkdirSync(path.join(home, "gone"), { recursive: true });
        const grokXShadowed = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === grokSettingsPath)!;
        assert.equal(grokXShadowed.states[0].canToggle, true);
        engine.toggleHook(grokXShadowed.id, true, "grok");
        assert.equal(fs.readFileSync(disabledPath, "utf8").trim(), "");
      }

      {
        const { home, write, engine } = openFixture(t, "packdeck-compat-broken-gone-compat-");
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const claudePath = path.join(home, ".claude", "settings.json");
        write(".cursor/hooks.json", threeHooks);
        fs.mkdirSync(path.dirname(claudePath), { recursive: true });
        fs.symlinkSync("../gone/../.cursor/hooks.json", claudePath);
        write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\n");

        const cursorLog = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo log")!.id;
        assert.throws(
          () => engine.toggleHook(cursorLog, false),
          /global\/hooks:pre_tool_use\[0\]\.hooks\[1\].*shift off echo noisy and onto echo guard/,
        );
        assert.equal(fs.readFileSync(cursorPath, "utf8"), threeHooks);

        fs.unlinkSync(claudePath);
        fs.rmSync(cursorPath);
        write(".claude/settings.json", threeHooks);
        write(".grok/config.toml", "[compat.claude]\nhooks = false\n");
        fs.symlinkSync("../gone/../.claude/settings.json", cursorPath);
        const claudeLog = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
        engine.toggleHook(claudeLog, false);
        engine.toggleHook(claudeLog, true);
        assert.equal(fs.readFileSync(claudePath, "utf8"), threeHooks);
      }

      {
        const { home, write, engine } = openFixture(t, "packdeck-compat-broken-gone-toml-");
        const reqPath = path.join(home, ".grok", "requirements.toml");
        const reqToml = [
          "[[hooks.PreToolUse]]",
          'matcher = "Shell"',
          'hooks = [{ type = "command", command = "echo A" }, { type = "command", command = "echo B" }, { type = "command", command = "echo C" }]',
          "",
        ].join("\n");
        write(".grok/requirements.toml", reqToml);
        fs.symlinkSync("../gone/../.grok/requirements.toml", path.join(home, ".grok", "config.toml"));
        const idA = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === reqPath && h.command === "echo A")!.id;

        write(".grok/disabled-hooks", "requirements/user:pre_tool_use[0].hooks[1]\n");
        assert.throws(() => engine.toggleHook(idA, false, "grok"), /requirements\/user:pre_tool_use\[0\]\.hooks\[1\].*shift/);
        assert.equal(fs.readFileSync(reqPath, "utf8"), reqToml);

        write(".grok/disabled-hooks", "user:pre_tool_use[0].hooks[1]\n");
        engine.toggleHook(idA, false, "grok");
        engine.toggleHook(idA, true, "grok");
        assert.equal(fs.readFileSync(reqPath, "utf8"), reqToml);
      }

      // Restoring a stashed hook into an absent folder (such as ~/.cursor or ~/.codex) must not create that folder
      // if doing so would make another symlinked Grok reader reachable and flip a disabled hook in another file.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-restore-redirects-other-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const codexDir = path.join(home, ".codex");
        const codexPath = path.join(codexDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        const soleNoisy = makeGroupJson(COMPAT_FILES[0], ["echo noisy"]);
        const soleCursor = makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]);
        const soleCodex = makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]);
        write(".claude/settings.json", soleNoisy);
        write(".cursor/hooks.json", soleCursor);
        write(".codex/hooks.json", soleCodex);
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(codexDir, { recursive: true });
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));

        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
        assert.throws(
          () => engine.toggleHook(cursorId, true),
          /global\/settings:pre_tool_use\[0\]\.hooks\[0\].*shifting off echo noisy/,
        );
        assert.equal(fs.existsSync(cursorDir), false);
        assert.throws(
          () => engine.switchNamedHooks([cursorId, codexId], true),
          (err: Error) =>
            err.message.includes(cursorId) &&
            !err.message.includes(codexId) &&
            err.message.includes("global/settings:pre_tool_use[0].hooks[0]") &&
            err.message.endsWith("nothing was switched"),
        );
        assert.equal(fs.existsSync(cursorDir), false);
        assert.equal(fs.existsSync(codexDir), false);
        const restoreNotices = engine.restore(true);
        assert.ok(
          restoreNotices.some((line) => line.includes(".cursor") && line.includes("missing")),
          restoreNotices.join(" | "),
        );
        assert.equal(fs.existsSync(cursorDir), false);
        assert.equal(fs.existsSync(codexDir), false);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);

        // Also exercise full engine.restore(true) directly hitting the parent-creation redirect guard when the
        // target parent is not currently an agent's own folder (e.g., ~/.claude after CLAUDE_CONFIG_DIR moved),
        // or when a stashed file's parent is absent outside missing-agent-folder skipping.
        {
          const { home: rHome, homes: rHomes, write: rWrite, engine: rEngine } = openFixture(t, "packdeck-compat-restore-redirect-restore-");
          const rClaudeDir = path.join(rHome, ".claude");
          const rClaudePath = path.join(rClaudeDir, "settings.json");
          const rCursorPath = path.join(rHome, ".cursor", "hooks.json");
          const rHooksDir = path.join(rHome, ".grok", "hooks");
          rWrite(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo noisy"]));
          rWrite(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
          rWrite(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[0]\n");
          const claudeId = rEngine.hooks().find((h) => h.sourceFile === rClaudePath && h.command === "echo claude-only")!.id;
          rEngine.toggleHook(claudeId, false);
          fs.rmSync(rClaudeDir, { recursive: true });
          fs.mkdirSync(rHooksDir, { recursive: true });
          fs.symlinkSync("../../.claude/../.cursor/hooks.json", path.join(rHooksDir, "linked.json"));

          const customClaudeDir = path.join(rHome, ".custom-claude");
          fs.mkdirSync(customClaudeDir, { recursive: true });
          const movedEngine = openEngine({
            home: rHomes.packdeck,
            homes: {
              ...rHomes,
              claude: customClaudeDir,
              skillRoots: rHomes.skillRoots.filter((r) => !r.path.startsWith(rClaudeDir)),
            },
            allowRoots: [rHome],
          });
          assert.deepEqual(disabledTargets(independentGrokHooks(rHome)), ["cursor:hooks.json|pre_tool_use|echo noisy"]);
          const redirectNotices = movedEngine.restore(true);
          assert.ok(
            redirectNotices.some((line) => line.includes("global/hooks:pre_tool_use[0].hooks[0]") && line.includes("echo noisy")),
            redirectNotices.join(" | "),
          );
          assert.equal(fs.existsSync(rClaudeDir), false);
          assert.equal(fs.readFileSync(rCursorPath, "utf8"), makeGroupJson(COMPAT_FILES[2], ["echo noisy"]));
          assert.deepEqual(disabledTargets(independentGrokHooks(rHome)), ["cursor:hooks.json|pre_tool_use|echo noisy"]);
        }

        if (fs.existsSync(codexPath)) {
          const codexBack = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
          engine.toggleHook(codexBack, false);
          fs.rmSync(codexDir, { recursive: true });
        }
        const codexStashedId = loadStashedHooks(homes.packdeck).find((e) => e.sourceFile === codexPath)!.id;
        fs.unlinkSync(path.join(hooksDir, "linked.json"));
        fs.symlinkSync("../../.codex/../.claude/settings.json", path.join(hooksDir, "linked.json"));
        assert.throws(
          () => engine.toggleHook(codexStashedId, true),
          /global\/settings:pre_tool_use\[0\]\.hooks\[0\].*shifting off echo noisy/,
        );
        assert.equal(fs.existsSync(codexDir), false);
        assert.equal(fs.readFileSync(claudePath, "utf8"), soleNoisy);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
      }

      for (const stage of ["beforeWrite", "ensurePrivateStaging"] as const) {
        let onWrite: ((file: string) => void) | undefined;
        const { home, write, engine } = openFixture(t, `packdeck-compat-restore-redirect-late-${stage}-`, (file) => { onWrite?.(file); });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo noisy"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
        fs.mkdirSync(hooksDir, { recursive: true });

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        engine.toggleHook(cursorId, false);
        fs.rmSync(cursorDir, { recursive: true });

        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let injected = false;
        const plantLink = () => {
          if (injected) return;
          injected = true;
          fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));
        };
        if (stage === "beforeWrite") {
          onWrite = (file) => { if (file === cursorPath) plantLink(); };
        } else {
          settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
            if (sourceFile === cursorPath) plantLink();
            return origEnsure(sourceFile, target, identity, links);
          };
        }
        try {
          assert.throws(
            () => engine.toggleHook(cursorId, true),
            /global\/settings:pre_tool_use\[0\]\.hooks\[0\].*shifting off echo noisy/,
            stage,
          );
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(injected, true, stage);
        assert.equal(fs.existsSync(cursorDir), false, `${stage}: parent dir cleaned up / never left behind`);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"], stage);
      }

      // Batch undo after Step 1 creates ~/.cursor and Step 2 (Codex) hits a late redirecting link must remove
      // ~/.cursor too; replacing a created directory must not delete the foreign directory and must report the failure;
      // stash-save failure after mkdir must also roll back the created parent.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-restore-parent-undo-", (file) => { onWrite?.(file); });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const codexDir = path.join(home, ".codex");
        const codexPath = path.join(codexDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo noisy"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
        fs.mkdirSync(hooksDir, { recursive: true });

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(codexDir, { recursive: true });

        let planted = false;
        onWrite = (file) => {
          if (file === codexPath && !planted) {
            planted = true;
            fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([cursorId, codexId], true),
          /global\/settings:pre_tool_use\[0\]\.hooks\[0\].*shifting off echo noisy/,
        );
        assert.equal(planted, true);
        assert.equal(fs.existsSync(cursorDir), false);
        assert.equal(fs.existsSync(codexDir), false);
        assert.equal(loadStashedHooks(homes.packdeck).length, 2);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);

        onWrite = undefined;
        fs.unlinkSync(path.join(hooksDir, "linked.json"));

        // Replaced empty parent directory during staging must not be deleted and must be reported in the error.
        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let replaced = false;
        let replacementIno = 0n;
        settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
          if (sourceFile === cursorPath && !replaced) {
            replaced = true;
            fs.rmSync(cursorDir, { recursive: true });
            fs.mkdirSync(cursorDir);
            replacementIno = fs.lstatSync(cursorDir, { bigint: true }).ino;
            fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));
          }
          return origEnsure(sourceFile, target, identity, links);
        };
        try {
          assert.throws(() => engine.toggleHook(cursorId, true), /was replaced after Packdeck created it/);
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(replaced, true);
        assert.equal(fs.existsSync(cursorDir), true);
        assert.equal(fs.lstatSync(cursorDir, { bigint: true }).ino, replacementIno);
        fs.rmSync(cursorDir, { recursive: true });
        fs.unlinkSync(path.join(hooksDir, "linked.json"));

        // Stash-save failure after creating ~/.cursor and writing hooks.json must roll back both file and folder.
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        const origRename = fs.renameSync;
        let failedStashSave = false;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (path.resolve(String(newPath)) === path.resolve(stashFile) && !failedStashSave) {
            failedStashSave = true;
            throw new Error("simulated stash save failure");
          }
          return origRename(oldPath, newPath);
        });
        try {
          assert.throws(() => engine.toggleHook(cursorId, true), /simulated stash save failure/);
        } finally {
          t.mock.restoreAll();
        }
        assert.equal(failedStashSave, true);
        assert.equal(fs.existsSync(cursorDir), false);
        assert.equal(loadStashedHooks(homes.packdeck).length, 2);

        // Batch undo and stash-save rollback must verify created parent/file identity before rmSync so a user's
        // replacement folder or identical copy of hooks.json is never deleted.
        const cursorAside = path.join(home, ".cursor-aside");
        let replacedDirIno = 0n;
        let replacedFileIno = 0n;
        let replacedBytes = "";
        onWrite = (file) => {
          if (file === codexPath) {
            replacedBytes = fs.readFileSync(cursorPath, "utf8");
            fs.renameSync(cursorDir, cursorAside);
            fs.mkdirSync(cursorDir);
            fs.writeFileSync(cursorPath, replacedBytes);
            replacedDirIno = fs.lstatSync(cursorDir, { bigint: true }).ino;
            replacedFileIno = fs.lstatSync(cursorPath, { bigint: true }).ino;
            throw new Error("simulated codex write failure");
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([cursorId, codexId], true),
          /simulated codex write failure.*was replaced after Packdeck created it.*left untouched/,
        );
        assert.equal(fs.existsSync(cursorPath), true);
        assert.equal(fs.readFileSync(cursorPath, "utf8"), replacedBytes);
        assert.equal(fs.lstatSync(cursorDir, { bigint: true }).ino, replacedDirIno);
        assert.equal(fs.lstatSync(cursorPath, { bigint: true }).ino, replacedFileIno);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(cursorAside, { recursive: true });
        onWrite = undefined;
      }

      for (const mode of [
        "batch-file-replaced",
        "batch-file-replaced-post-rename",
        "batch-existing-file-replaced",
        "stash-save-existing-file-replaced",
        "stash-save-dir-replaced",
      ] as const) {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-undo-replace-${mode}-`, (file) => { onWrite?.(file); });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const codexDir = path.join(home, ".codex");
        const codexPath = path.join(codexDir, "hooks.json");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);

        if (mode === "batch-file-replaced") {
          write(".cursor/keep.txt", "keep\n");
          fs.rmSync(cursorPath);
          fs.rmSync(codexDir, { recursive: true });
          const fileAside = path.join(cursorDir, "hooks.aside.json");
          let replacedFileIno = 0n;
          let replacedBytes = "";
          onWrite = (file) => {
            if (file === codexPath) {
              replacedBytes = fs.readFileSync(cursorPath, "utf8");
              fs.renameSync(cursorPath, fileAside);
              fs.writeFileSync(cursorPath, replacedBytes);
              replacedFileIno = fs.lstatSync(cursorPath, { bigint: true }).ino;
              throw new Error("simulated codex failure");
            }
          };
          assert.throws(
            () => engine.switchNamedHooks([cursorId, codexId], true),
            /simulated codex failure.*was replaced after Packdeck created it.*left untouched/,
          );
          assert.equal(fs.readFileSync(cursorPath, "utf8"), replacedBytes);
          assert.equal(fs.lstatSync(cursorPath, { bigint: true }).ino, replacedFileIno);
        } else if (mode === "batch-file-replaced-post-rename") {
          // Substituting an identical copy immediately after renameSync to cursorPath must still be caught by the
          // verified staged identity from atomicWriteSettings rather than adopting the replacement's identity.
          write(".cursor/keep.txt", "keep\n");
          fs.rmSync(cursorPath);
          fs.rmSync(codexDir, { recursive: true });
          const fileAside = path.join(cursorDir, "hooks.aside.json");
          const origRename = fs.renameSync;
          let replacedFileIno = 0n;
          let replacedBytes = "";
          t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
            origRename(oldPath, newPath);
            if (path.resolve(String(newPath)) === path.resolve(cursorPath) && replacedFileIno === 0n) {
              replacedBytes = fs.readFileSync(cursorPath, "utf8");
              origRename(cursorPath, fileAside);
              fs.writeFileSync(cursorPath, replacedBytes);
              replacedFileIno = fs.lstatSync(cursorPath, { bigint: true }).ino;
            }
          });
          onWrite = (file) => {
            if (file === codexPath) throw new Error("simulated codex failure");
          };
          try {
            assert.throws(
              () => engine.switchNamedHooks([cursorId, codexId], true),
              /simulated codex failure.*was replaced after Packdeck created it.*left untouched/,
            );
          } finally {
            t.mock.restoreAll();
          }
          assert.notEqual(replacedFileIno, 0n);
          assert.equal(fs.readFileSync(cursorPath, "utf8"), replacedBytes);
          assert.equal(fs.lstatSync(cursorPath, { bigint: true }).ino, replacedFileIno);
        } else if (mode === "batch-existing-file-replaced") {
          // Retaining the existing empty hooks.json means rollback overwrites rather than deletes; it must still check
          // the staged identity before overwriting a replacement copy.
          fs.rmSync(codexDir, { recursive: true });
          const fileAside = path.join(cursorDir, "hooks.aside.json");
          let replacedFileIno = 0n;
          let replacedBytes = "";
          onWrite = (file) => {
            if (file === codexPath) {
              replacedBytes = fs.readFileSync(cursorPath, "utf8");
              fs.renameSync(cursorPath, fileAside);
              fs.writeFileSync(cursorPath, replacedBytes);
              replacedFileIno = fs.lstatSync(cursorPath, { bigint: true }).ino;
              throw new Error("simulated codex failure");
            }
          };
          assert.throws(
            () => engine.switchNamedHooks([cursorId, codexId], true),
            /simulated codex failure.*was replaced after Packdeck wrote it.*left untouched/,
          );
          assert.equal(fs.readFileSync(cursorPath, "utf8"), replacedBytes);
          assert.equal(fs.lstatSync(cursorPath, { bigint: true }).ino, replacedFileIno);
        } else if (mode === "stash-save-existing-file-replaced") {
          const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
          const fileAside = path.join(cursorDir, "hooks.aside.json");
          const origRename = fs.renameSync;
          let replacedFileIno = 0n;
          let replacedBytes = "";
          t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
            if (path.resolve(String(newPath)) === path.resolve(stashFile) && replacedFileIno === 0n) {
              replacedBytes = fs.readFileSync(cursorPath, "utf8");
              origRename(cursorPath, fileAside);
              fs.writeFileSync(cursorPath, replacedBytes);
              replacedFileIno = fs.lstatSync(cursorPath, { bigint: true }).ino;
              throw new Error("simulated stash save failure");
            }
            return origRename(oldPath, newPath);
          });
          try {
            assert.throws(
              () => engine.toggleHook(cursorId, true),
              /simulated stash save failure.*was replaced after Packdeck wrote it.*left untouched/,
            );
          } finally {
            t.mock.restoreAll();
          }
          assert.equal(fs.readFileSync(cursorPath, "utf8"), replacedBytes);
          assert.equal(fs.lstatSync(cursorPath, { bigint: true }).ino, replacedFileIno);
        } else {
          fs.rmSync(cursorDir, { recursive: true });
          const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
          const cursorAside = path.join(home, ".cursor-aside");
          const origRename = fs.renameSync;
          let replacedDirIno = 0n;
          let replacedFileIno = 0n;
          let replacedBytes = "";
          t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
            if (path.resolve(String(newPath)) === path.resolve(stashFile) && replacedDirIno === 0n) {
              replacedBytes = fs.readFileSync(cursorPath, "utf8");
              origRename(cursorDir, cursorAside);
              fs.mkdirSync(cursorDir);
              fs.writeFileSync(cursorPath, replacedBytes);
              replacedDirIno = fs.lstatSync(cursorDir, { bigint: true }).ino;
              replacedFileIno = fs.lstatSync(cursorPath, { bigint: true }).ino;
              throw new Error("simulated stash save failure");
            }
            return origRename(oldPath, newPath);
          });
          try {
            assert.throws(
              () => engine.toggleHook(cursorId, true),
              /simulated stash save failure.*was replaced after Packdeck created it.*left untouched/,
            );
          } finally {
            t.mock.restoreAll();
          }
          assert.equal(fs.readFileSync(cursorPath, "utf8"), replacedBytes);
          assert.equal(fs.lstatSync(cursorDir, { bigint: true }).ino, replacedDirIno);
          assert.equal(fs.lstatSync(cursorPath, { bigint: true }).ino, replacedFileIno);
        }
      }

      // Later step in a batch redirecting an earlier already-published destination must stop and roll back the
      // earlier restore so its disabled hook stays off in Grok Build.
      for (const stage of ["beforeWrite", "ensurePrivateStaging"] as const) {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-batch-earlier-redirect-${stage}-`, (file) => { onWrite?.(file); });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const codexDir = path.join(home, ".codex");
        const codexPath = path.join(codexDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[0]\n");
        fs.mkdirSync(hooksDir, { recursive: true });

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(codexDir, { recursive: true });

        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let planted = false;
        const plantLink = () => {
          if (planted) return;
          planted = true;
          fs.symlinkSync("../../.codex/../.cursor/hooks.json", path.join(hooksDir, "linked.json"));
        };
        if (stage === "beforeWrite") {
          onWrite = (file) => { if (file === codexPath) plantLink(); };
        } else {
          settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
            if (sourceFile === codexPath) plantLink();
            return origEnsure(sourceFile, target, identity, links);
          };
        }
        try {
          assert.throws(
            () => engine.switchNamedHooks([cursorId, codexId], true),
            /readers changed|would change .*from global\/hooks: to global\/linked:, shifting off echo cursor-only/,
            stage,
          );
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(planted, true, stage);
        assert.equal(fs.existsSync(cursorDir), false, stage);
        assert.equal(fs.existsSync(codexDir), false, stage);
        assert.equal(loadStashedHooks(homes.packdeck).length, 2, stage);
        assert.deepEqual(activeTargets(independentGrokHooks(home)), [], stage);
      }

      // A combined batch whose created directories restore the exact saved reader (global/linked via ~/.codex)
      // must publish prerequisite ~/.codex before ~/.cursor in both ID orders so echo cursor-only never becomes
      // active between steps, and must check actual on-disk reachability at publication and undo.
      for (const order of ["codex-first", "cursor-first"] as const) {
        const writeOrder: string[] = [];
        const activeAtWrite: string[][] = [];
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-batch-complete-plan-${order}-`, (file) => {
          writeOrder.push(file);
          activeAtWrite.push(activeTargets(independentGrokHooks(home)));
        });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const codexDir = path.join(home, ".codex");
        const codexPath = path.join(codexDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.codex/../.cursor/hooks.json", path.join(hooksDir, "linked.json"));
        write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[0]\n");

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);
        assert.equal(
          loadStashedHooks(homes.packdeck).find((e) => e.sourceFile === cursorPath)?.grokDisabledLine,
          "global/linked:pre_tool_use[0].hooks[0]",
          order,
        );
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(codexDir, { recursive: true });

        writeOrder.length = 0;
        activeAtWrite.length = 0;
        engine.switchNamedHooks(order === "codex-first" ? [codexId, cursorId] : [cursorId, codexId], true);
        assert.deepEqual(writeOrder, [codexPath, cursorPath], order);
        assert.deepEqual(activeAtWrite, [[], []], order);
        assert.equal(fs.existsSync(cursorPath), true, order);
        assert.equal(fs.existsSync(codexPath), true, order);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0, order);
        assert.deepEqual(
          disabledTargets(independentGrokHooks(home)),
          ["grok:linked.json|pre_tool_use|echo cursor-only"],
          order,
        );
      }

      // If prerequisite ~/.codex vanishes before Cursor publishes, Cursor must not trust a future/virtual ~/.codex,
      // and rolling back Codex must preserve both original stash entries rather than dropping Codex's copy.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-prereq-vanish-", (file) => { onWrite?.(file); });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const codexDir = path.join(home, ".codex");
        const codexPath = path.join(codexDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.codex/../.cursor/hooks.json", path.join(hooksDir, "linked.json"));
        write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[0]\n");

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);
        const stashedBefore = loadStashedHooks(homes.packdeck);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(codexDir, { recursive: true });

        onWrite = (file) => {
          if (file === cursorPath) fs.rmSync(codexDir, { recursive: true });
        };
        assert.throws(() => engine.switchNamedHooks([cursorId, codexId], true), /readers changed/);
        assert.equal(fs.existsSync(cursorDir), false);
        assert.equal(fs.existsSync(codexDir), false);
        assert.deepEqual(loadStashedHooks(homes.packdeck), stashedBefore);
        assert.deepEqual(activeTargets(independentGrokHooks(home)), []);
      }

      // Switching off three files when the middle file is replaced before the third fails must preserve the middle
      // hook's stash record when the first file's undo succeeds.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-undo-preserves-sibling-stash-", (file) => { onWrite?.(file); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        const origClaude = makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]);
        write(".claude/settings.json", origClaude);
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;

        const cursorAside = path.join(home, ".cursor", "hooks.aside.json");
        let replacedIno = 0n;
        let replacedBytes = "";
        onWrite = (file) => {
          if (file === codexPath) {
            replacedBytes = fs.readFileSync(cursorPath, "utf8");
            fs.renameSync(cursorPath, cursorAside);
            fs.writeFileSync(cursorPath, replacedBytes);
            replacedIno = fs.lstatSync(cursorPath, { bigint: true }).ino;
            throw new Error("simulated codex failure");
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([claudeId, cursorId, codexId], false),
          /simulated codex failure.*was replaced after Packdeck wrote it.*left untouched/,
        );
        assert.equal(fs.readFileSync(claudePath, "utf8"), origClaude);
        assert.equal(fs.readFileSync(cursorPath, "utf8"), replacedBytes);
        assert.equal(fs.lstatSync(cursorPath, { bigint: true }).ino, replacedIno);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [cursorId]);
      }

      // Inverse settings edits during batch undo and stash-save rollback must re-check live disabled-hooks so a
      // newly added off line is never shifted onto or off another hook.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-undo-inverse-shifts-new-line-", (file) => { onWrite?.(file); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy", "echo guard"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const claudeLogId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;

        onWrite = (file) => {
          if (file === codexPath) {
            write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([claudeLogId, codexId], false),
          /disabled-hooks changed.*could not be put back.*shift off echo noisy/,
        );
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [claudeLogId]);
      }

      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-stash-save-inverse-shifts-new-line-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy", "echo guard"]));
        const claudeLogId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
        engine.toggleHook(claudeLogId, false);

        const origRename = fs.renameSync;
        let injected = false;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (path.resolve(String(newPath)) === path.resolve(stashFile) && !injected) {
            injected = true;
            write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
            throw new Error("simulated stash save failure");
          }
          return origRename(oldPath, newPath);
        });
        try {
          assert.throws(
            () => engine.toggleHook(claudeLogId, true),
            /simulated stash save failure.*rollback failed.*shift off echo noisy and onto echo guard/,
          );
        } finally {
          t.mock.restoreAll();
        }
        assert.equal(injected, true);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
      }

      // Failed staging after mkdir must keep the newly created directory when removing it would unmask a hook that
      // the person disabled through a link traversing that directory during staging.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-staging-cleanup-keeps-prereq-");
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo noisy"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        engine.toggleHook(cursorId, false);
        fs.rmSync(cursorDir, { recursive: true });

        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let injected = false;
        settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
          if (sourceFile === cursorPath && !injected) {
            injected = true;
            write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[0]\n");
          }
          return origEnsure(sourceFile, target, identity, links);
        };
        try {
          assert.throws(
            () => engine.toggleHook(cursorId, true),
            /shifting onto echo noisy.*kept .*\.cursor so the disabled hook stays off in Grok Build/,
          );
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(injected, true);
        assert.equal(fs.existsSync(cursorDir), true);
        assert.equal(fs.existsSync(cursorPath), false);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [cursorId]);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["grok:linked.json|pre_tool_use|echo noisy"]);
      }

      // Failed staging must also keep ~/.cursor when removing it would extend a newly added global/settings line
      // from native ~/.grok/hooks/settings.json onto ~/.claude/settings.json.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-staging-cleanup-no-new-neighbor-off-");
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-hook"]));
        write(".grok/hooks/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo native-hook"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        engine.toggleHook(cursorId, false);
        fs.rmSync(cursorDir, { recursive: true });

        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let injected = false;
        settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
          if (sourceFile === cursorPath && !injected) {
            injected = true;
            write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
          }
          return origEnsure(sourceFile, target, identity, links);
        };
        try {
          assert.throws(
            () => engine.toggleHook(cursorId, true),
            /kept .*\.cursor so another hook does not go off in Grok Build/,
          );
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(injected, true);
        assert.equal(fs.existsSync(cursorDir), true);
        assert.equal(fs.existsSync(cursorPath), false);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [cursorId]);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["grok:settings.json|pre_tool_use|echo native-hook"]);
        assert.ok(activeTargets(independentGrokHooks(home)).includes("grok:linked.json|pre_tool_use|echo claude-hook"));
      }

      // Failed staging cleanup must distinguish reinstating an identical pre-existing disabled occurrence from
      // disabling a newly appended or replaced Claude command whose slot happened to exist on a different file.
      for (const variant of ["appended-slot", "replaced-command"] as const) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-staging-cleanup-occurrence-${variant}-`);
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".grok/hooks/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo native-0", "echo native-1"]));
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
        write(
          ".claude/settings.json",
          makeGroupJson(COMPAT_FILES[0], variant === "appended-slot" ? ["echo claude-0"] : ["echo claude-0", "echo claude-old-off"]),
        );
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        if (variant === "appended-slot") {
          fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));
        }

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        engine.toggleHook(cursorId, false);
        fs.rmSync(cursorDir, { recursive: true });

        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let injected = false;
        settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
          if (sourceFile === cursorPath && !injected) {
            injected = true;
            if (variant === "replaced-command") {
              fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));
            }
            write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-0", "echo claude-new"]));
            throw new Error("simulated staging failure");
          }
          return origEnsure(sourceFile, target, identity, links);
        };
        try {
          assert.throws(
            () => engine.toggleHook(cursorId, true),
            /simulated staging failure.*kept .*\.cursor so another hook does not go off in Grok Build/,
            variant,
          );
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(injected, true, variant);
        assert.equal(fs.existsSync(cursorDir), true, variant);
        assert.equal(fs.existsSync(cursorPath), false, variant);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [cursorId], variant);
        assert.ok(activeTargets(independentGrokHooks(home)).includes("grok:linked.json|pre_tool_use|echo claude-new"), variant);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["grok:settings.json|pre_tool_use|echo native-1"], variant);
      }

      // When undo removes a newly restored hook after a new disabled-hooks line covered it, the re-stashed record
      // must keep that covering line so a later restore onto another slot refuses rather than running the hook.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-undo-preserves-new-off-line-", (file) => { onWrite?.(file); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
        const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(noisyId, false);
        engine.toggleHook(codexId, false);

        onWrite = (file) => {
          if (file === codexPath) write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
        };
        assert.throws(() => engine.switchNamedHooks([noisyId, codexId], true), /disabled-hooks changed/);
        assert.equal(
          loadStashedHooks(homes.packdeck).find((e) => e.id === noisyId)?.grokDisabledLine,
          "global/settings:pre_tool_use[0].hooks[1]",
        );
        onWrite = undefined;
        engine.toggleHook(logId, false);
        assert.throws(
          () => engine.toggleHook(noisyId, true),
          /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*global\/settings:pre_tool_use\[0\]\.hooks\[0\] where Grok Build would run it/,
        );
      }

      // If saving the newly covering disabled-hooks protection keeps failing on compensation rollback, Packdeck must
      // stop without removing noisy from settings.json so noisy stays off once writes recover; similarly, if a new
      // covering line arrives while batch undo is staged, undo must refuse before removing noisy.
      {
        const { home, write, engine } = openFixture(t, "packdeck-compat-stash-save-persistent-failure-keeps-hook-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const stashFile = path.join(home, ".packdeck", "disabled-hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
        const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
        const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
        engine.toggleHook(noisyId, false);

        const origRename = fs.renameSync;
        let failures = 0;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (path.resolve(String(newPath)) === path.resolve(stashFile)) {
            failures += 1;
            if (failures === 1) write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
            throw new Error("simulated persistent stash save failure");
          }
          return origRename(oldPath, newPath);
        });
        try {
          assert.throws(
            () => engine.toggleHook(noisyId, true),
            /simulated persistent stash save failure.*rollback failed: simulated persistent stash save failure/,
          );
        } finally {
          t.mock.restoreAll();
        }
        assert.equal(failures, 2);
        assert.ok(fs.readFileSync(claudePath, "utf8").includes("echo noisy"));
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
        assert.throws(() => engine.toggleHook(logId, false), /global\/settings:pre_tool_use\[0\]\.hooks\[1\]/);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
        assert.equal(activeTargets(independentGrokHooks(home)).includes("claude:settings.json|pre_tool_use|echo noisy"), false);
      }

      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-undo-staging-new-off-line-", (file) => { onWrite?.(file); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(noisyId, false);
        engine.toggleHook(codexId, false);

        let codexFailed = false;
        let injectedDuringUndo = false;
        const origEnsure = settingsAclOps.ensurePrivateStaging;
        settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
          if (codexFailed && sourceFile === claudePath && !injectedDuringUndo) {
            injectedDuringUndo = true;
            write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
          }
          return origEnsure(sourceFile, target, identity, links);
        };
        onWrite = (file) => {
          if (file === codexPath) {
            codexFailed = true;
            throw new Error("simulated codex failure");
          }
        };
        try {
          assert.throws(
            () => engine.switchNamedHooks([noisyId, codexId], true),
            /simulated codex failure.*disabled-hooks changed/,
          );
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(injectedDuringUndo, true);
        assert.ok(fs.readFileSync(claudePath, "utf8").includes("echo noisy"));
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [codexId]);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"]);
      }

      // Stash-save compensation rollback must also record a newly covering disabled line on the retained stash entry.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-stash-save-preserves-new-off-line-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
        const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
        const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
        engine.toggleHook(noisyId, false);
        const origRename = fs.renameSync;
        let failedOnce = false;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (path.resolve(String(newPath)) === path.resolve(stashFile) && !failedOnce) {
            failedOnce = true;
            write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
            throw new Error("simulated stash save failure");
          }
          return origRename(oldPath, newPath);
        });
        try {
          assert.throws(() => engine.toggleHook(noisyId, true), /simulated stash save failure/);
        } finally {
          t.mock.restoreAll();
        }
        assert.equal(failedOnce, true);
        assert.equal(
          loadStashedHooks(homes.packdeck).find((e) => e.id === noisyId)?.grokDisabledLine,
          "global/settings:pre_tool_use[0].hooks[1]",
        );
        engine.toggleHook(logId, false);
        assert.throws(
          () => engine.toggleHook(noisyId, true),
          /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*global\/settings:pre_tool_use\[0\]\.hooks\[0\] where Grok Build would run it/,
        );
      }

      // Restoring into existing emptied files when the middle file is deleted before the third fails must retain the
      // middle hook's stash record, leave the missing file untouched, and restore all three stash entries cleanly.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-undo-keeps-stash-when-existing-deleted-", (file) => { onWrite?.(file); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(claudeId, false);
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);
        const emptiedClaude = fs.readFileSync(claudePath, "utf8");
        const stashedBefore = loadStashedHooks(homes.packdeck);

        onWrite = (file) => {
          if (file === codexPath) {
            fs.rmSync(cursorPath);
            throw new Error("simulated codex failure");
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([claudeId, cursorId, codexId], true),
          /simulated codex failure.*is no longer present after Packdeck wrote it.*kept stashed record/,
        );
        assert.equal(fs.readFileSync(claudePath, "utf8"), emptiedClaude);
        assert.equal(fs.existsSync(cursorPath), false);
        assert.deepEqual(loadStashedHooks(homes.packdeck), stashedBefore);
      }

      // If a harmless hand edit (such as appending a newline) leaves a restored hook live on disk when a later batch
      // step fails, undo must leave the hand edit alone without re-stashing the still-live hook (so a later Restore
      // never duplicates it), while a partial hand edit that deletes one of two hooks retains only the missing hook.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-undo-newline-no-duplicate-", (file) => { onWrite?.(file); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(claudeId, false);
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);
        const emptiedClaude = fs.readFileSync(claudePath, "utf8");
        let handEditedCursor = "";

        onWrite = (file) => {
          if (file === codexPath) {
            fs.appendFileSync(cursorPath, "\n");
            handEditedCursor = fs.readFileSync(cursorPath, "utf8");
            throw new Error("simulated codex failure");
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([claudeId, cursorId, codexId], true),
          (err: Error) =>
            /simulated codex failure/.test(err.message) &&
            /hooks\.json changed/.test(err.message) &&
            !err.message.includes("kept stashed record"),
        );
        assert.equal(fs.readFileSync(claudePath, "utf8"), emptiedClaude);
        assert.equal(fs.readFileSync(cursorPath, "utf8"), handEditedCursor);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [claudeId, codexId]);
        onWrite = undefined;
        engine.restore(true);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0);
        const cursorHooksAfter = engine.hooks().filter((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only");
        assert.equal(cursorHooksAfter.length, 1);
      }

      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-undo-partial-hand-edit-", (file) => { onWrite?.(file); });
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-a", "echo cursor-b"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const cursorAId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-a")!.id;
        const cursorBId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-b")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(cursorAId, false);
        engine.toggleHook(cursorBId, false);
        engine.toggleHook(codexId, false);

        onWrite = (file) => {
          if (file === codexPath) {
            write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-b"]) + "\n");
            throw new Error("simulated codex failure");
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([cursorAId, cursorBId, codexId], true),
          /simulated codex failure.*hooks\.json changed.*kept stashed record/,
        );
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [cursorAId, codexId]);
        onWrite = undefined;
        engine.restore(true);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0);
        const cursorCmds = engine.hooks().filter((h) => h.sourceFile === cursorPath).map((h) => h.command).sort();
        assert.deepEqual(cursorCmds, ["echo cursor-a", "echo cursor-b"]);
      }

      // A live read error (EIO) on disabled-hooks.json after publishing settings on Restore must fail closed and roll
      // back the settings write rather than reading [] and overwriting unrelated stashed hooks.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-strict-stash-read-eio-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        engine.toggleHook(claudeId, false);
        engine.toggleHook(cursorId, false);
        const emptiedClaude = fs.readFileSync(claudePath, "utf8");
        const stashedBefore = loadStashedHooks(homes.packdeck);

        const origRename = fs.renameSync;
        const origReadFile = fs.readFileSync;
        let claudePublished = false;
        let injectedEio = false;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          origRename(oldPath, newPath);
          if (path.resolve(String(newPath)) === path.resolve(claudePath)) claudePublished = true;
        });
        t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
          if (claudePublished && !injectedEio && typeof args[0] === "string" && path.resolve(args[0]) === path.resolve(stashFile)) {
            injectedEio = true;
            const err = new Error("EIO: i/o error, read") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
          return (origReadFile as (...a: unknown[]) => unknown)(...args);
        });
        try {
          assert.throws(() => engine.toggleHook(claudeId, true), /cannot read .*disabled-hooks\.json.*EIO/);
        } finally {
          t.mock.restoreAll();
        }
        assert.equal(injectedEio, true);
        assert.equal(fs.readFileSync(claudePath, "utf8"), emptiedClaude);
        assert.deepEqual(loadStashedHooks(homes.packdeck), stashedBefore);
      }

      // Full Restore must report an unreadable or malformed disabled-hooks.json as a notice without overwriting it,
      // while continuing to restore unrelated stashed MCP servers and quarantined entities.
      for (const failureMode of ["invalid-json", "eio"] as const) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-restore-corrupt-hook-stash-${failureMode}-`);
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        const mcpPath = path.join(home, ".cursor", "mcp.json");
        const scriptPath = path.join(home, ".codex", "hooks", "guard.sh");
        const mcpOriginal = JSON.stringify({ mcpServers: { demo: { command: "echo", args: ["hi"] } } }, null, 2) + "\n";
        const scriptOriginal = "#!/bin/sh\necho guard\n";
        write(".cursor/mcp.json", mcpOriginal);
        write(".codex/hooks/guard.sh", scriptOriginal);
        const mcpId = engine.mcpServers().find((s) => s.sourceFile === mcpPath && s.name === "demo")!.id;
        const scriptId = engine.hooks().find((h) => h.sourceFile === scriptPath)!.id;
        engine.toggleMcpServer(mcpId, false);
        engine.toggleHook(scriptId, false);
        assert.equal(fs.existsSync(scriptPath), false);

        const corruptText = failureMode === "invalid-json" ? "{not-json" : "[]\n";
        fs.mkdirSync(homes.packdeck, { recursive: true });
        fs.writeFileSync(stashFile, corruptText);

        const origReadFile = fs.readFileSync;
        let injectedEio = false;
        if (failureMode === "eio") {
          t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
            if (typeof args[0] === "string" && path.resolve(args[0]) === path.resolve(stashFile)) {
              injectedEio = true;
              const err = new Error("EIO: i/o error, read") as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
            return (origReadFile as (...a: unknown[]) => unknown)(...args);
          });
        }
        let notices: string[];
        try {
          notices = engine.restore(true);
        } finally {
          t.mock.restoreAll();
        }
        if (failureMode === "eio") assert.equal(injectedEio, true);
        assert.ok(
          notices.some((line) =>
            line.includes("Packdeck could not restore stashed hooks:") &&
            (failureMode === "invalid-json" ? line.includes("not valid JSON") : line.includes("EIO")),
          ),
          `${failureMode}: ${JSON.stringify(notices)}`,
        );
        assert.equal(fs.readFileSync(stashFile, "utf8"), corruptText, failureMode);
        assert.equal(fs.readFileSync(mcpPath, "utf8"), mcpOriginal, failureMode);
        assert.equal(fs.readFileSync(scriptPath, "utf8"), scriptOriginal, failureMode);
      }

      // An undo write must retain its verified staged identity until its stash save settles so a failed stash save
      // rollback cannot overwrite a replacement file written after the undo restored the bytes.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-undo-keeps-staged-identity-", (file) => { onWrite?.(file); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo keep-stashed"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo keep-stashed")!.id;
        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        // Pre-stash an unrelated hook so dropping cursor during undo saves disabled-hooks.json via atomic rename.
        engine.toggleHook(claudeId, false);

        let codexFailed = false;
        let replacedIno = 0n;
        let replacedBytes = "";
        const cursorAside = path.join(home, ".cursor", "hooks.aside.json");
        const origRename = fs.renameSync;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (codexFailed && path.resolve(String(newPath)) === path.resolve(stashFile) && replacedIno === 0n) {
            replacedBytes = fs.readFileSync(cursorPath, "utf8");
            origRename(cursorPath, cursorAside);
            fs.writeFileSync(cursorPath, replacedBytes);
            replacedIno = fs.lstatSync(cursorPath, { bigint: true }).ino;
            throw new Error("simulated undo stash save failure");
          }
          return origRename(oldPath, newPath);
        });
        onWrite = (file) => {
          if (file === codexPath) {
            codexFailed = true;
            throw new Error("simulated codex failure");
          }
        };
        try {
          assert.throws(
            () => engine.switchNamedHooks([cursorId, codexId], false),
            /simulated undo stash save failure.*rollback failed.*was replaced after Packdeck wrote it.*left untouched/,
          );
        } finally {
          t.mock.restoreAll();
        }
        assert.notEqual(replacedIno, 0n);
        assert.equal(fs.readFileSync(cursorPath, "utf8"), replacedBytes);
        assert.equal(fs.lstatSync(cursorPath, { bigint: true }).ino, replacedIno);
      }

      // If undo of Cursor leaves a replaced hooks.json on disk, undo of Codex must keep ~/.codex so Cursor stays off.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, write, engine } = openFixture(t, "packdeck-compat-prereq-undo-keeps-dir-", (file) => { onWrite?.(file); });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const codexDir = path.join(home, ".codex");
        const codexPath = path.join(codexDir, "hooks.json");
        const copilotDir = path.join(home, ".copilot");
        const copilotPath = path.join(copilotDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        write(".copilot/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo copilot-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.codex/../.cursor/hooks.json", path.join(hooksDir, "linked.json"));
        write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[0]\n");

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        const copilotId = engine.hooks().find((h) => h.sourceFile === copilotPath && h.command === "echo copilot-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);
        engine.toggleHook(copilotId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(codexDir, { recursive: true });
        fs.rmSync(copilotDir, { recursive: true });

        const cursorAside = path.join(cursorDir, "hooks.aside.json");
        onWrite = (file) => {
          if (file === copilotPath) {
            const bytes = fs.readFileSync(cursorPath, "utf8");
            fs.renameSync(cursorPath, cursorAside);
            fs.writeFileSync(cursorPath, bytes);
            throw new Error("simulated copilot failure");
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([cursorId, codexId, copilotId], true),
          /simulated copilot failure.*was replaced after Packdeck created it.*removing .*\.codex would change .*shifting off echo cursor-only.*kept .*\.codex so the disabled hook stays off in Grok Build/,
        );
        assert.equal(fs.existsSync(cursorPath), true);
        assert.equal(fs.existsSync(codexDir), true);
        assert.equal(fs.existsSync(codexPath), false);
        assert.deepEqual(activeTargets(independentGrokHooks(home)), []);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["grok:linked.json|pre_tool_use|echo cursor-only"]);
      }

      // Mutual missing-folder cycle: refused without suggesting impossible separate restores when both hooks have
      // disabled lines, allowed when no disabled lines affect either reader, and still refused on late disabled lines.
      {
        const { home, write, engine } = openFixture(t, "packdeck-compat-prereq-cycle-");
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const claudeDir = path.join(home, ".claude");
        const claudePath = path.join(claudeDir, "settings.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.claude/../.cursor/hooks.json", path.join(hooksDir, "link-cursor.json"));
        fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "link-claude.json"));
        write(".grok/disabled-hooks", "global/link-cursor:pre_tool_use[0].hooks[0]\nglobal/link-claude:pre_tool_use[0].hooks[0]\n");

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(claudeId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(claudeDir, { recursive: true });

        assert.throws(
          () => engine.switchNamedHooks([cursorId, claudeId], true),
          (err: Error) =>
            /cycle/.test(err.message) &&
            !err.message.includes("restore them separately") &&
            err.message.endsWith("nothing was switched"),
        );
        assert.equal(fs.existsSync(cursorDir), false);
        assert.equal(fs.existsSync(claudeDir), false);
      }

      for (const [label, extraLines, order] of [
        ["no-disabled-file", "", "cursor-first"],
        ["unrelated-events-cursor-first", "global/hooks:post_tool_use[0].hooks[0]\nglobal/settings:post_tool_use[0].hooks[0]\n", "cursor-first"],
        ["unrelated-events-claude-first", "global/hooks:post_tool_use[0].hooks[0]\nglobal/settings:post_tool_use[0].hooks[0]\n", "claude-first"],
      ] as const) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-prereq-cycle-safe-${label}-`);
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const claudeDir = path.join(home, ".claude");
        const claudePath = path.join(claudeDir, "settings.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.claude/../.cursor/hooks.json", path.join(hooksDir, "link-cursor.json"));
        fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "link-claude.json"));
        if (extraLines) write(".grok/disabled-hooks", extraLines);

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(claudeId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(claudeDir, { recursive: true });

        engine.switchNamedHooks(order === "cursor-first" ? [cursorId, claudeId] : [claudeId, cursorId], true);
        assert.equal(fs.existsSync(cursorPath), true, label);
        assert.equal(fs.existsSync(claudePath), true, label);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0, label);
      }

      // A JSON-to-JSON cycle whose intermediate and final readers keep the exact same hooks disabled must succeed
      // in both ID orders while keeping both commands off at every publication step.
      for (const [label, extraLines, order, expectedFirst] of [
        [
          "both-covered-cursor-first",
          "global/link-cursor:pre_tool_use[0].hooks[0]\nglobal/link-claude:pre_tool_use[0].hooks[0]\nglobal/hooks:pre_tool_use[0].hooks[0]\nglobal/settings:pre_tool_use[0].hooks[0]\n",
          "cursor-first",
          "cursor",
        ],
        [
          "both-covered-claude-first",
          "global/link-cursor:pre_tool_use[0].hooks[0]\nglobal/link-claude:pre_tool_use[0].hooks[0]\nglobal/hooks:pre_tool_use[0].hooks[0]\nglobal/settings:pre_tool_use[0].hooks[0]\n",
          "claude-first",
          "claude",
        ],
        [
          "cursor-covered-claude-first",
          "global/link-cursor:pre_tool_use[0].hooks[0]\nglobal/link-claude:pre_tool_use[0].hooks[0]\nglobal/hooks:pre_tool_use[0].hooks[0]\n",
          "claude-first",
          "cursor",
        ],
      ] as const) {
        const writeOrder: string[] = [];
        const activeAtWrite: string[][] = [];
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-prereq-cycle-covered-${label}-`, (file) => {
          writeOrder.push(file);
          activeAtWrite.push(activeTargets(independentGrokHooks(home)));
        });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const claudeDir = path.join(home, ".claude");
        const claudePath = path.join(claudeDir, "settings.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.claude/../.cursor/hooks.json", path.join(hooksDir, "link-cursor.json"));
        fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "link-claude.json"));
        write(".grok/disabled-hooks", extraLines);

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(claudeId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(claudeDir, { recursive: true });
        writeOrder.length = 0;
        activeAtWrite.length = 0;

        engine.switchNamedHooks(order === "cursor-first" ? [cursorId, claudeId] : [claudeId, cursorId], true);
        assert.equal(writeOrder[0], expectedFirst === "cursor" ? cursorPath : claudePath, label);
        assert.deepEqual(activeAtWrite, [[], []], label);
        assert.equal(fs.existsSync(cursorPath), true, label);
        assert.equal(fs.existsSync(claudePath), true, label);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0, label);
        assert.deepEqual(activeTargets(independentGrokHooks(home)), [], label);
        assert.deepEqual(
          disabledTargets(independentGrokHooks(home)),
          ["grok:link-claude.json|pre_tool_use|echo claude-only", "grok:link-cursor.json|pre_tool_use|echo cursor-only"],
          label,
        );
      }

      for (const [label, targetFile, lateLine, stage] of [
        ["step0-temp-prefix", "cursor", "global/hooks:pre_tool_use[0].hooks[0]\n", "beforeWrite"],
        ["step1-final-prefix", "claude", "global/link-cursor:pre_tool_use[0].hooks[0]\n", "beforeWrite"],
        ["step1-temp-prefix", "claude", "global/hooks:pre_tool_use[0].hooks[0]\n", "beforeWrite"],
        ["step1-temp-prefix-staging", "claude", "global/hooks:pre_tool_use[0].hooks[0]\n", "ensurePrivateStaging"],
        ["step1-final-prefix-staging", "claude", "global/link-cursor:pre_tool_use[0].hooks[0]\n", "ensurePrivateStaging"],
      ] as const) {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-prereq-cycle-late-${label}-`, (file) => { onWrite?.(file); });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const claudeDir = path.join(home, ".claude");
        const claudePath = path.join(claudeDir, "settings.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.claude/../.cursor/hooks.json", path.join(hooksDir, "link-cursor.json"));
        fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "link-claude.json"));

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(claudeId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(claudeDir, { recursive: true });

        const targetPath = targetFile === "cursor" ? cursorPath : claudePath;
        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let injected = false;
        const injectLine = () => {
          if (injected) return;
          injected = true;
          write(".grok/disabled-hooks", lateLine);
        };
        if (stage === "beforeWrite") {
          onWrite = (file) => { if (file === targetPath) injectLine(); };
        } else {
          settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
            if (sourceFile === targetPath) injectLine();
            return origEnsure(sourceFile, target, identity, links);
          };
        }
        try {
          const expectedErr =
            label === "step1-temp-prefix-staging"
              ? /kept .*\.claude so another hook does not go off in Grok Build/
              : label === "step1-final-prefix-staging"
                ? /kept .*\.claude so the disabled hook stays off in Grok Build/
                : /readers changed|disabled-hooks changed|would change .*from global\/hooks: to global\/link-cursor:/;
          assert.throws(() => engine.switchNamedHooks([cursorId, claudeId], true), expectedErr, label);
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(injected, true, label);
        assert.equal(fs.existsSync(cursorDir), false, label);
        assert.equal(fs.existsSync(claudePath), false, label);
        assert.equal(fs.existsSync(claudeDir), stage === "ensurePrivateStaging", label);
        assert.equal(loadStashedHooks(homes.packdeck).length, 2, label);
        assert.deepEqual(activeTargets(independentGrokHooks(home)), [], label);
        if (label === "step1-temp-prefix") {
          assert.equal(
            loadStashedHooks(homes.packdeck).find((e) => e.id === cursorId)?.grokDisabledLine,
            "global/hooks:pre_tool_use[0].hooks[0]",
            label,
          );
        } else if (label === "step1-final-prefix-staging") {
          assert.equal(
            loadStashedHooks(homes.packdeck).find((e) => e.id === cursorId)?.grokDisabledLine,
            "global/link-cursor:pre_tool_use[0].hooks[0]",
            label,
          );
        }
      }

      // Distinguish two timings when a command matching global/hooks:post_tool_use[0].hooks[0] is added to the
      // already-published Cursor file: in beforeWrite (~/.claude still absent), late-post starts off under global/hooks
      // so creating ~/.claude would genuinely shift off it and is refused before mkdir; in ensurePrivateStaging
      // (~/.claude already created), late-post starts active under global/link-cursor, confirmation stops on the
      // staging layout change without falsely claiming a disabled-to-active shift, and cleanup keeps ~/.claude so
      // late-post does not go off under global/hooks.
      for (const stage of ["beforeWrite", "ensurePrivateStaging"] as const) {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-prereq-cycle-late-hook-${stage}-`, (file) => { onWrite?.(file); });
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const claudeDir = path.join(home, ".claude");
        const claudePath = path.join(claudeDir, "settings.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.claude/../.cursor/hooks.json", path.join(hooksDir, "link-cursor.json"));
        fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "link-claude.json"));
        write(".grok/disabled-hooks", "global/hooks:post_tool_use[0].hooks[0]\nglobal/settings:post_tool_use[0].hooks[0]\n");

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(claudeId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.rmSync(claudeDir, { recursive: true });

        const addPostToolUse = () => {
          const doc = JSON.parse(fs.readFileSync(cursorPath, "utf8")) as { version?: number; hooks: Record<string, unknown> };
          doc.hooks.PostToolUse = [{ matcher: "Shell", hooks: [{ type: "command", command: "echo late-post" }] }];
          fs.writeFileSync(cursorPath, JSON.stringify(doc, null, 2) + "\n");
        };
        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let injected = false;
        if (stage === "beforeWrite") {
          onWrite = (file) => {
            if (file === claudePath && !injected) {
              injected = true;
              addPostToolUse();
            }
          };
        } else {
          settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
            if (sourceFile === claudePath && !injected) {
              injected = true;
              addPostToolUse();
            }
            return origEnsure(sourceFile, target, identity, links);
          };
        }
        try {
          const expectedErr = stage === "beforeWrite"
            ? /global\/hooks:post_tool_use\[0\]\.hooks\[0\].*shifting off echo late-post/
            : /changed while Packdeck was staging.*kept .*\.claude so another hook does not go off in Grok Build/;
          assert.throws(() => engine.switchNamedHooks([cursorId, claudeId], true), expectedErr, stage);
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(injected, true, stage);
        assert.equal(fs.existsSync(claudePath), false, stage);
        assert.equal(fs.existsSync(claudeDir), stage === "ensurePrivateStaging", stage);
        assert.equal(fs.existsSync(cursorPath), true, stage);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [claudeId], stage);
        if (stage === "beforeWrite") {
          assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["cursor:hooks.json|post_tool_use|echo late-post"], stage);
          assert.deepEqual(activeTargets(independentGrokHooks(home)), ["cursor:hooks.json|pre_tool_use|echo cursor-only"], stage);
        } else {
          assert.deepEqual(disabledTargets(independentGrokHooks(home)), [], stage);
          assert.deepEqual(
            activeTargets(independentGrokHooks(home)),
            ["grok:link-cursor.json|post_tool_use|echo late-post", "grok:link-cursor.json|pre_tool_use|echo cursor-only"],
            stage,
          );
        }
      }

      // Restoring many missing JSON files in one folder must reuse one overlay and reader table per confirmation
      // instead of rescanning all parent folders for every guard in the batch.
      {
        const { home, write, engine } = openFixture(t, "packdeck-compat-batch-overlay-reuse-");
        const hooksDir = path.join(home, ".grok", "hooks");
        const count = 20;
        const files: string[] = [];
        const ids: string[] = [];
        write(".grok/hooks/keep.txt", "keep\n");
        for (let i = 0; i < count; i += 1) {
          const name = `h${String(i).padStart(2, "0")}.json`;
          write(`.grok/hooks/${name}`, makeGroupJson(COMPAT_FILES[0], [`echo hook-${i}`]));
          files.push(path.join(hooksDir, name));
        }
        for (let i = 0; i < count; i += 1) {
          const id = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === files[i] && h.command === `echo hook-${i}`)!.id;
          ids.push(id);
        }
        engine.switchNamedHooks(ids, false, "grok");
        for (const f of files) fs.rmSync(f);

        const origReaddir = fs.readdirSync;
        let hooksDirReads = 0;
        t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
          if (path.resolve(String(args[0])) === path.resolve(hooksDir)) hooksDirReads += 1;
          return (origReaddir as (...a: unknown[]) => unknown)(...args);
        });
        try {
          engine.switchNamedHooks(ids, true, "grok");
        } finally {
          t.mock.restoreAll();
        }
        for (const f of files) assert.equal(fs.existsSync(f), true, f);
        // Without per-confirmation overlay reuse, 20 files do > 20 * 10 = 200+ extra dirCaseSensitivity reads on hooksDir.
        assert.ok(hooksDirReads < 120, `expected bounded hooksDir readdirSync calls, got ${hooksDirReads}`);
      }

      {
        const { home, write, engine } = openFixture(t, "packdeck-compat-restore-redirect-toml-");
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        write(".grok/requirements.toml", [
          "[[hooks.PreToolUse]]",
          'matcher = "Shell"',
          'hooks = [{ type = "command", command = "echo req-noisy" }]',
          "",
        ].join("\n"));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".grok/disabled-hooks", "user:pre_tool_use[0].hooks[0]\n");

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        engine.toggleHook(cursorId, false);
        fs.rmSync(cursorDir, { recursive: true });
        fs.symlinkSync("../.cursor/../.grok/requirements.toml", path.join(home, ".grok", "config.toml"));

        assert.throws(
          () => engine.toggleHook(cursorId, true),
          /user:pre_tool_use\[0\]\.hooks\[0\].*echo req-noisy/,
        );
        assert.equal(fs.existsSync(cursorDir), false);
      }

      // On POSIX, backslashes are literal filename bytes (never separators) and case-sensitive names must not collapse.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-restore-backslash-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        const linkedPath = path.join(hooksDir, "linked.json");
        const soleNoisy = makeGroupJson(COMPAT_FILES[0], ["echo noisy"]);
        write(".claude/other.txt", "keep\n");
        write(".claude/settings.json", soleNoisy);
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.claude/settings.json", linkedPath);
        write(".grok/disabled-hooks", "global/linked:pre_tool_use[0].hooks[0]\n");

        const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
        engine.toggleHook(noisyId, false);
        assert.equal(loadStashedHooks(homes.packdeck)[0].grokDisabledLine, "global/linked:pre_tool_use[0].hooks[0]");
        fs.rmSync(claudePath);

        for (const badTarget of [
          "..\\..\\.claude\\settings.json",
          "../../.claude\\settings.json",
          `${home}\\.claude\\settings.json`,
        ]) {
          fs.unlinkSync(linkedPath);
          fs.symlinkSync(badTarget, linkedPath);
          assert.throws(
            () => engine.toggleHook(noisyId, true),
            /global\/linked:pre_tool_use\[0\]\.hooks\[0\].*global\/settings:pre_tool_use\[0\]\.hooks\[0\]/,
            badTarget,
          );
          assert.throws(
            () => engine.switchNamedHooks([noisyId], true),
            (err: Error) =>
              err.message.includes("global/linked:pre_tool_use[0].hooks[0]") &&
              err.message.includes("global/settings:pre_tool_use[0].hooks[0]") &&
              err.message.endsWith("nothing was switched"),
            badTarget,
          );
          const notices = engine.restore(true);
          assert.ok(
            notices.some((line) => line.includes("global/linked:pre_tool_use[0].hooks[0]") && line.includes("global/settings:pre_tool_use[0].hooks[0]")),
            `${badTarget}: ${notices.join(" | ")}`,
          );
          assert.equal(fs.existsSync(claudePath), false, badTarget);
        }

        const claudeDir = path.join(home, ".claude");
        const claudeCaseSensitive = caseSensitive(claudeDir);
        const homeCaseSensitive = caseSensitive(home);
        fs.unlinkSync(linkedPath);
        fs.symlinkSync("../../.claude/Settings.json", linkedPath);
        if (claudeCaseSensitive) {
          // A differently cased symlink alias (.Claude -> .claude) in home must not fool .claude case detection.
          const aliasPath = path.join(home, ".Claude");
          if (homeCaseSensitive) fs.symlinkSync(claudeDir, aliasPath);
          try {
            assert.throws(
              () => engine.toggleHook(noisyId, true),
              /global\/linked:pre_tool_use\[0\]\.hooks\[0\].*global\/settings:pre_tool_use\[0\]\.hooks\[0\]/,
              "case-sensitive Settings.json with .Claude alias",
            );
            assert.equal(fs.existsSync(claudePath), false);
          } finally {
            if (homeCaseSensitive) fs.unlinkSync(aliasPath);
          }

          // When .claude holds only non-alphabetic entries so lookup case cannot be observed, report uncertainty.
          const otherPath = path.join(claudeDir, "other.txt");
          const numPath = path.join(claudeDir, "123");
          fs.rmSync(otherPath);
          fs.writeFileSync(numPath, "keep\n");
          try {
            assert.throws(
              () => engine.toggleHook(noisyId, true),
              /differs only in letter case.*volume case sensitivity could not be verified/,
              "unobservable .claude reports case sensitivity uncertainty",
            );
            assert.equal(fs.existsSync(claudePath), false);
          } finally {
            fs.rmSync(numPath, { force: true });
            fs.writeFileSync(otherPath, "keep\n");
          }
        } else {
          engine.toggleHook(noisyId, true);
          assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["grok:linked.json|pre_tool_use|echo noisy"]);
        }
      }

      // Multi-reader TOML restore: when both config.toml (user:) and unsigned requirements.toml (requirements/user:)
      // link to plain ~/.kimi/config.toml and both disabled slot 0, restoring into group 1 where only user: covers it
      // must refuse so the requirements/user: occurrence cannot start running.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-toml-partial-coverage-");
        const kimiCfg = path.join(home, ".kimi", "config.toml");
        const shellGroup = [
          "[[hooks.PreToolUse]]",
          'matcher = "Shell"',
          'hooks = [{ type = "command", command = "echo A" }]',
          "",
        ].join("\n");
        write(".kimi/config.toml", shellGroup);
        fs.mkdirSync(path.join(home, ".grok"), { recursive: true });
        fs.symlinkSync(kimiCfg, path.join(home, ".grok", "config.toml"));
        fs.symlinkSync(kimiCfg, path.join(home, ".grok", "requirements.toml"));
        write(
          ".grok/disabled-hooks",
          [
            "user:pre_tool_use[0].hooks[0]",
            "requirements/user:pre_tool_use[0].hooks[0]",
            "user:pre_tool_use[1].hooks[0]",
          ].join("\n") + "\n",
        );

        const kimiId = engine.hooks().find((h) => h.sourceFile === kimiCfg && h.command === "echo A")!.id;
        engine.toggleHook(kimiId, false);
        const stashed = loadStashedHooks(homes.packdeck);
        assert.equal(stashed.length, 1);
        assert.deepEqual(stashed[0].grokDisabledLines, [
          "user:pre_tool_use[0].hooks[0]",
          "requirements/user:pre_tool_use[0].hooks[0]",
        ]);

        const emptyRead = '[[hooks.PreToolUse]]\nmatcher = "Read"\nhooks = []\n';
        write(".kimi/config.toml", emptyRead);
        assert.throws(
          () => engine.toggleHook(kimiId, true),
          /requirements\/user:pre_tool_use\[0\]\.hooks\[0\].*requirements\/user:pre_tool_use\[1\]\.hooks\[0\]/,
        );
        assert.throws(
          () => engine.switchNamedHooks([kimiId], true),
          (err: Error) =>
            err.message.includes("requirements/user:pre_tool_use[0].hooks[0]") &&
            err.message.includes("requirements/user:pre_tool_use[1].hooks[0]") &&
            err.message.endsWith("nothing was switched"),
        );
        const notices = engine.restore(true);
        assert.ok(
          notices.some((line) => line.includes("requirements/user:pre_tool_use[0].hooks[0]") && line.includes("requirements/user:pre_tool_use[1].hooks[0]")),
          notices.join(" | "),
        );
        assert.equal(fs.readFileSync(kimiCfg, "utf8"), emptyRead);
        assert.equal(loadStashedHooks(homes.packdeck).length, 1);
      }

      // Appending a stashed grouped TOML hook after a hand-edited direct [[hooks.PreToolUse]] entry must use the
      // parser's true groupIndex (1, not 0) so a disabled slot on the appended hook still refuses restore.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-toml-append-direct-");
        const cfgPath = path.join(home, ".grok", "config.toml");
        const groupedToml = [
          "[[hooks.PreToolUse]]",
          'matcher = "Shell"',
          'hooks = [{ type = "command", command = "echo grouped" }]',
          "",
        ].join("\n");
        write(".grok/config.toml", groupedToml);
        const id = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo grouped")!.id;
        engine.toggleHook(id, false, "grok");

        const directToml = '[[hooks.PreToolUse]]\nmatcher = "Shell"\ncommand = "echo flat"\n';
        write(".grok/config.toml", directToml);
        write(".grok/disabled-hooks", "user:pre_tool_use[0].hooks[0]\nuser:pre_tool_use[1].hooks[0]\n");

        assert.throws(() => engine.toggleHook(id, true, "grok"), /keep the restored hook disabled/);
        assert.throws(() => engine.switchNamedHooks([id], true, "grok"), /keep the restored hook disabled.*nothing was switched$/);
        const notices = engine.restore(true);
        assert.ok(notices.some((line) => line.includes("keep the restored hook disabled")), notices.join(" | "));
        assert.equal(fs.readFileSync(cfgPath, "utf8"), directToml);
        assert.equal(loadStashedHooks(homes.packdeck).length, 1);
      }
    }

    // Per-occurrence TOML checks: restoring A into [X, B, C] where X, B, C share a command (with different env or
    // identical fields) must refuse shifting disabled slots [1] and [2] and must refuse native slot mismatches.
    for (const variant of ["fast-path", "hand-edited"] as const) {
      for (const order of ["stash-first", "native-first"] as const) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-toml-occ-${variant}-${order}-`);
        const cfgPath = path.join(home, ".grok", "config.toml");
        const disabledPath = path.join(home, ".grok", "disabled-hooks");
        const tomlDoc = [
          "[[hooks.PreToolUse]]",
          'matcher = "Shell"',
          "hooks = [",
          '  { type = "command", command = "echo A" },',
          '  { type = "command", command = "echo same", env = { SLOT = "X" } },',
          '  { type = "command", command = "echo same", env = { SLOT = "B" } },',
          '  { type = "command", command = "echo same", env = { SLOT = "C" } },',
          "]",
          "",
        ].join("\n");
        write(".grok/config.toml", tomlDoc);

        const idA = engine.hooks({ harness: "grok" }).find((h) => h.command === "echo A")!.id;
        engine.toggleHook(idA, false, "grok");
        if (variant === "hand-edited") {
          fs.appendFileSync(cfgPath, "\n# hand edit forcing structural TOML reinsert\n");
        }
        const cfgMid = fs.readFileSync(cfgPath, "utf8");
        const stashMid = loadStashedHooks(homes.packdeck);
        const disBC = "user:pre_tool_use[0].hooks[1]\nuser:pre_tool_use[0].hooks[2]\n";
        write(".grok/disabled-hooks", disBC);

        const grokNow = engine.hooks({ harness: "grok" }).filter((h) => h.sourceFile === cfgPath && !h.stashed);
        const idC = grokNow.find((h) => h.grokHookName === "user:pre_tool_use[0].hooks[2]")!.id;
        assert.deepEqual(
          independentGrokHooks(home).map((h) => [h.grokName, h.disabled]),
          [
            ["user:pre_tool_use[0].hooks[0]", false],
            ["user:pre_tool_use[0].hooks[1]", true],
            ["user:pre_tool_use[0].hooks[2]", true],
          ],
          `${variant}-${order}`,
        );

        assert.throws(
          () => engine.switchNamedHooks(order === "stash-first" ? [idA, idC] : [idC, idA], true, "grok"),
          (err: Error) =>
            err.message.includes("user:pre_tool_use[0].hooks[1]") &&
            err.message.includes("user:pre_tool_use[0].hooks[2]") &&
            err.message.endsWith("nothing was switched"),
          `${variant}-${order}`,
        );
        assert.equal(fs.readFileSync(cfgPath, "utf8"), cfgMid, `${variant}-${order}`);
        assert.equal(fs.readFileSync(disabledPath, "utf8"), disBC, `${variant}-${order}`);
        assert.deepEqual(loadStashedHooks(homes.packdeck), stashMid, `${variant}-${order}`);
      }
    }

    // Native TOML planned-mutation check when stash restore is allowed (config.toml -> requirements.toml with all
    // user: slots [0..3] disabled so stashing A through requirements.toml saves user:pre_tool_use[0].hooks[0] and
    // permits restoring A while shifting native C) plus late env-only replacement check at publication.
    if (process.platform !== "win32") {
      const tomlDoc = [
        "[[hooks.PreToolUse]]",
        'matcher = "Shell"',
        "hooks = [",
        '  { type = "command", command = "echo A" },',
        '  { type = "command", command = "echo same", env = { SLOT = "X" } },',
        '  { type = "command", command = "echo same", env = { SLOT = "B" } },',
        '  { type = "command", command = "echo same", env = { SLOT = "C" } },',
        "]",
        "",
      ].join("\n");
      const tomlIdentical = [
        "[[hooks.PreToolUse]]",
        'matcher = "Shell"',
        "hooks = [",
        '  { type = "command", command = "echo A" },',
        '  { type = "command", command = "echo dup" },',
        '  { type = "command", command = "echo dup" },',
        '  { type = "command", command = "echo dup" },',
        "]",
        "",
      ].join("\n");
      const disAll = [
        "user:pre_tool_use[0].hooks[0]",
        "user:pre_tool_use[0].hooks[1]",
        "user:pre_tool_use[0].hooks[2]",
        "user:pre_tool_use[0].hooks[3]",
      ].join("\n") + "\n";
      for (const [label, doc] of [["distinct-env", tomlDoc], ["identical-dup", tomlIdentical]] as const) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-toml-planned-dup-${label}-`);
        const reqPath = path.join(home, ".grok", "requirements.toml");
        const cfgPath = path.join(home, ".grok", "config.toml");
        const disabledPath = path.join(home, ".grok", "disabled-hooks");
        write(".grok/requirements.toml", doc);
        fs.symlinkSync(reqPath, cfgPath);
        write(".grok/disabled-hooks", disAll);

        const idA = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === reqPath && h.command === "echo A")!.id;
        engine.toggleHook(idA, false, "grok");
        assert.equal(loadStashedHooks(homes.packdeck)[0].grokDisabledLine, "user:pre_tool_use[0].hooks[0]", label);
        const reqMid = fs.readFileSync(reqPath, "utf8");
        const idC = engine.hooks({ harness: "grok" }).find((h) => h.sourceFile === cfgPath && h.grokHookName === "user:pre_tool_use[0].hooks[2]")!.id;

        for (const order of [[idA, idC], [idC, idA]]) {
          assert.throws(
            () => engine.switchNamedHooks(order, true, "grok"),
            (err: Error) =>
              err.message.includes(idC) &&
              err.message.includes("user:pre_tool_use[0].hooks[2]") &&
              err.message.endsWith("nothing was switched"),
            label,
          );
          assert.equal(fs.readFileSync(reqPath, "utf8"), reqMid, label);
          assert.equal(fs.readFileSync(disabledPath, "utf8"), disAll, label);
        }

        if (label === "distinct-env") {
          const origEnsure = settingsAclOps.ensurePrivateStaging;
          let mutated = false;
          settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
            if (sourceFile === disabledPath && !mutated) {
              mutated = true;
              write(".grok/requirements.toml", reqMid.replace('SLOT = "C"', 'SLOT = "B"'));
            }
            return origEnsure(sourceFile, target, identity, links);
          };
          try {
            assert.throws(() => engine.toggleHook(idC, true, "grok"), /changed while Packdeck was preparing|now matches/);
          } finally {
            settingsAclOps.ensurePrivateStaging = origEnsure;
          }
          assert.equal(mutated, true);
          assert.equal(fs.readFileSync(disabledPath, "utf8"), disAll);
        }
      }

      // Partial undo with identical duplicates where only the second copy is disabled must keep the protected second
      // entry (with its disabled line and slot metadata) rather than the first unprotected entry.
      {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-partial-undo-disabled-dup-", (file) => { onWrite?.(file); });
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo dup", "echo dup"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\n");
        const cursorHooks = engine.hooks().filter((h) => h.sourceFile === cursorPath && h.command === "echo dup").sort((a, b) => (a.hookIndex ?? 0) - (b.hookIndex ?? 0));
        assert.equal(cursorHooks.length, 2);
        const [firstId, secondId] = cursorHooks.map((h) => h.id);
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(secondId, false);
        engine.toggleHook(firstId, false);
        engine.toggleHook(codexId, false);

        onWrite = (file) => {
          if (file === codexPath) {
            write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo dup"]));
            throw new Error("simulated codex failure");
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([firstId, secondId, codexId], true),
          /simulated codex failure.*hooks\.json changed.*kept stashed record/,
        );
        const kept = loadStashedHooks(homes.packdeck);
        assert.deepEqual(kept.map((e) => e.id), [secondId, codexId]);
        assert.equal(kept.find((e) => e.id === secondId)?.grokDisabledLine, "global/hooks:pre_tool_use[0].hooks[1]");
        onWrite = undefined;
        engine.restore(true);
        assert.equal(loadStashedHooks(homes.packdeck).length, 0);
        assert.deepEqual(activeTargets(independentGrokHooks(home)), ["cursor:hooks.json|pre_tool_use|echo dup"]);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["cursor:hooks.json|pre_tool_use|echo dup"]);
      }

      // Failed compensation after a harmless hand edit (trailing newline), unreadable file during undo, or a new
      // Grok disabled line blocking inverse removal must reconcile the live hook out of the stash when writes recover,
      // and if saves keep failing or the file was unreadable on undo, replay must still refuse to insert a duplicate.
      for (const mode of ["recover-on-second-save", "persistent-save-failure", "unreadable-on-undo", "blocked-by-new-off-line"] as const) {
        if (mode === "unreadable-on-undo" && process.getuid?.() === 0) continue;
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-comp-live-newline-${mode}-`);
        const claudePath = path.join(home, ".claude", "settings.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
        const targetCmd = mode === "blocked-by-new-off-line" ? "echo log" : "echo noisy";
        const targetId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === targetCmd)!.id;
        engine.toggleHook(targetId, false);

        const origRename = fs.renameSync;
        let fails = 0;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (path.resolve(String(newPath)) === path.resolve(stashFile)) {
            if (mode === "persistent-save-failure" || fails === 0) {
              fails += 1;
              if (fails === 1) {
                if (mode === "unreadable-on-undo") fs.chmodSync(claudePath, 0o000);
                else if (mode === "blocked-by-new-off-line") write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
                else fs.appendFileSync(claudePath, "\n");
              }
              throw new Error("simulated stash rename failure");
            }
          }
          return origRename(oldPath, newPath);
        });
        try {
          const expectedErr =
            mode === "unreadable-on-undo"
              ? /simulated stash rename failure.*rollback failed.*EACCES/
              : mode === "blocked-by-new-off-line"
                ? /simulated stash rename failure.*rollback failed.*global\/settings:pre_tool_use\[0\]\.hooks\[0\]/
                : /simulated stash rename failure.*rollback failed.*settings\.json changed/;
          assert.throws(() => engine.toggleHook(targetId, true), expectedErr, mode);
        } finally {
          t.mock.restoreAll();
          if (mode === "unreadable-on-undo") fs.chmodSync(claudePath, 0o600);
        }
        if (mode === "recover-on-second-save" || mode === "blocked-by-new-off-line") {
          assert.equal(loadStashedHooks(homes.packdeck).length, 0, mode);
        } else {
          assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [targetId], mode);
          assert.throws(() => engine.toggleHook(targetId, true), /already contains.*refusing to insert a duplicate copy/, mode);
          const notices = engine.restore(true);
          assert.ok(notices.some((n) => n.includes("already contains") && n.includes("refusing to insert a duplicate copy")), mode);
        }
        const liveHooks = (JSON.parse(fs.readFileSync(claudePath, "utf8")) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command?: string }> }> } }).hooks.PreToolUse.flatMap((g) => g.hooks);
        assert.equal(liveHooks.filter((h) => h.command === targetCmd).length, 1, mode);
        assert.equal(
          engine.hooks().filter((h) => h.sourceFile === claudePath && h.command === targetCmd && h.states.some((s) => s.status === "on")).length,
          1,
          mode,
        );
      }

      // Removing a hook must confirm the recovery backup is intact in disabled-hooks.json at publication (forward off)
      // and before compensation removal (corrupted stash after Restore), leaving externally modified stash untouched.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-forward-off-tampered-stash-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        const original = makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]);
        write(".claude/settings.json", original);
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let tampered = false;
        settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
          if (sourceFile === claudePath && !tampered) {
            tampered = true;
            fs.writeFileSync(stashFile, "[]\n");
          }
          return origEnsure(sourceFile, target, identity, links);
        };
        try {
          assert.throws(() => engine.toggleHook(claudeId, false), /no longer holds the saved recovery record/);
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(tampered, true);
        assert.equal(fs.readFileSync(claudePath, "utf8"), original);
        assert.equal(fs.readFileSync(stashFile, "utf8"), "[]\n");
      }

      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-comp-corrupt-stash-keeps-live-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        engine.toggleHook(claudeId, false);
        const origRename = fs.renameSync;
        let corrupted = false;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          origRename(oldPath, newPath);
          if (path.resolve(String(newPath)) === path.resolve(claudePath) && !corrupted) {
            corrupted = true;
            fs.writeFileSync(stashFile, "{corrupt");
          }
        });
        try {
          assert.throws(() => engine.toggleHook(claudeId, true), /not valid JSON.*rollback failed:.*not valid JSON/);
        } finally {
          t.mock.restoreAll();
        }
        assert.equal(corrupted, true);
        assert.ok(fs.readFileSync(claudePath, "utf8").includes("echo claude-only"));
        assert.equal(fs.readFileSync(stashFile, "utf8"), "{corrupt");
      }

      // When ~/.grok/hooks itself is a symlink whose target becomes reachable only after Restore creates ~/.cursor,
      // planned reader discovery must enumerate that reachable directory and refuse before mkdir in single and batch Restore.
      for (const mode of ["single", "batch"] as const) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-reachable-hooks-dir-${mode}-`);
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        const storeDir = path.join(home, "store");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo noisy", "echo guard"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        fs.mkdirSync(storeDir, { recursive: true });
        fs.symlinkSync("../.claude/settings.json", path.join(storeDir, "linked.json"));
        fs.rmSync(path.join(home, ".grok", "hooks"), { recursive: true, force: true });
        fs.symlinkSync("../.cursor/../store", path.join(home, ".grok", "hooks"));
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\nglobal/linked:pre_tool_use[0].hooks[1]\n");

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(cursorId, false);
        engine.toggleHook(codexId, false);
        fs.rmSync(cursorDir, { recursive: true });

        assert.throws(
          () => (mode === "single" ? engine.toggleHook(cursorId, true) : engine.switchNamedHooks([cursorId, codexId], true)),
          /global\/settings:pre_tool_use\[0\]\.hooks\[0\].*global\/linked:pre_tool_use\[0\]\.hooks\[1\].*shifting off echo noisy and onto echo guard/,
          mode,
        );
        assert.equal(fs.existsSync(cursorDir), false, mode);
        assert.equal(loadStashedHooks(homes.packdeck).length, 2, mode);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo noisy"], mode);
        assert.deepEqual(activeTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo guard"], mode);
      }

      // HTTP handlers at the same URL differing only in routing headers must not be conflated as the same disabled
      // occurrence during staging cleanup (and header values must never be disclosed in errors); TOML HTTP headers
      // must likewise distinguish different requests during replay live-copy checks.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-http-headers-identity-");
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        const makeHttpSettings = (routeHeader: string) =>
          `${JSON.stringify({
            theme: "dark",
            hooks: {
              PreToolUse: [{
                matcher: "Shell",
                hooks: [
                  { type: "command", command: "echo claude-0" },
                  { type: "http", url: "https://hooks.example.test/check", headers: { "X-Route": routeHeader } },
                ],
              }],
            },
          }, null, 2)}\n`;
        write(".grok/hooks/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo native-0", "echo native-1"]));
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
        write(".claude/settings.json", makeHttpSettings("secret-route-alpha"));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        engine.toggleHook(cursorId, false);
        fs.rmSync(cursorDir, { recursive: true });

        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let injected = false;
        settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
          if (sourceFile === cursorPath && !injected) {
            injected = true;
            fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));
            write(".claude/settings.json", makeHttpSettings("secret-route-beta"));
            throw new Error("simulated staging failure");
          }
          return origEnsure(sourceFile, target, identity, links);
        };
        try {
          assert.throws(
            () => engine.toggleHook(cursorId, true),
            (err: Error) =>
              /kept .*\.cursor so another hook does not go off in Grok Build/.test(err.message) &&
              !err.message.includes("secret-route-alpha") &&
              !err.message.includes("secret-route-beta"),
          );
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(injected, true);
        assert.equal(fs.existsSync(cursorDir), true);
        assert.equal(fs.existsSync(cursorPath), false);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [cursorId]);

        // TOML HTTP headers: replacing a stashed TOML HTTP hook with a different header allows Restore, while keeping
        // the exact same header refuses duplicate replay.
        const tomlHeaderDoc = (routeHeader: string) => [
          "[[hooks.PreToolUse]]",
          'matcher = "Shell"',
          "[[hooks.PreToolUse.hooks]]",
          'type = "http"',
          'url = "https://hooks.example.test/toml"',
          "[hooks.PreToolUse.hooks.headers]",
          `X-Route = "${routeHeader}"`,
          "",
        ].join("\n");
        const { home: tHome, write: tWrite, engine: tEngine } = openFixture(t, "packdeck-compat-toml-http-headers-");
        const kimiPath = path.join(tHome, ".kimi", "config.toml");
        tWrite(".kimi/config.toml", tomlHeaderDoc("toml-secret-a"));
        const kimiId = tEngine.hooks().find((h) => h.sourceFile === kimiPath && h.url === "https://hooks.example.test/toml")!.id;
        tEngine.toggleHook(kimiId, false);
        tWrite(".kimi/config.toml", tomlHeaderDoc("toml-secret-a"));
        assert.throws(() => tEngine.toggleHook(kimiId, true), /already contains.*refusing to insert a duplicate copy/);
        tWrite(".kimi/config.toml", tomlHeaderDoc("toml-secret-b"));
        tEngine.toggleHook(kimiId, true);
        assert.equal(tEngine.hooks().filter((h) => h.sourceFile === kimiPath && h.url === "https://hooks.example.test/toml").length, 2);
      }

      // Multi-hook LIFO restore where a later step inserts ahead of an earlier step must capture live covering
      // disabled-hooks lines using each missing hook's final position in finalText rather than stale intermediate indices.
      for (const [label, disLine] of [
        ["disable-shifted-second", "global/settings:pre_tool_use[0].hooks[1]\n"],
        ["disable-first-not-second", "global/settings:pre_tool_use[0].hooks[0]\n"],
      ] as const) {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-lifo-reconcile-prot-${label}-`, (file) => { onWrite?.(file); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const codexPath = path.join(home, ".codex", "hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo first", "echo second"]));
        write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
        const firstId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo first")!.id;
        const secondId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo second")!.id;
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        engine.toggleHook(firstId, false);
        engine.toggleHook(secondId, false);
        engine.toggleHook(codexId, false);

        onWrite = (file) => {
          if (file === codexPath) {
            write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo first"]));
            write(".grok/disabled-hooks", disLine);
            throw new Error("simulated codex failure");
          }
        };
        assert.throws(
          () => engine.switchNamedHooks([firstId, secondId, codexId], true),
          /simulated codex failure.*settings\.json changed.*kept stashed record/,
          label,
        );
        const keptSecond = loadStashedHooks(homes.packdeck).find((e) => e.id === secondId);
        assert.ok(keptSecond, label);
        onWrite = undefined;
        if (label === "disable-shifted-second") {
          assert.equal(keptSecond.grokDisabledLine, "global/settings:pre_tool_use[0].hooks[1]", label);
          engine.toggleHook(firstId, false);
          assert.throws(
            () => engine.toggleHook(secondId, true),
            /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*global\/settings:pre_tool_use\[0\]\.hooks\[0\] where Grok Build would run it/,
            label,
          );
        } else {
          assert.equal(keptSecond.grokDisabledLine, undefined, label);
          engine.toggleHook(firstId, false);
          assert.throws(
            () => engine.toggleHook(secondId, true),
            /global\/settings:pre_tool_use\[0\]\.hooks\[0\].*would keep the restored hook disabled/,
            label,
          );
        }
      }

      // Simultaneous external edits to settings and disabled-hooks.json must leave the externally modified, wiped, or
      // corrupted stash untouched and report conflicts accurately across forward off, compensation, and deleted-file rollback.
      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-simultaneous-off-edit-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        const original = makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]);
        write(".claude/settings.json", original);
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let editedStash = "";
        settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
          if (sourceFile === claudePath && !editedStash) {
            const records = JSON.parse(fs.readFileSync(stashFile, "utf8")) as Array<{ hookSnapshot: { name: string } }>;
            records[0].hookSnapshot.name = "hand-edited-backup";
            editedStash = JSON.stringify(records, null, 2) + "\n";
            fs.writeFileSync(stashFile, editedStash);
            fs.appendFileSync(claudePath, "\n");
          }
          return origEnsure(sourceFile, target, identity, links);
        };
        try {
          assert.throws(() => engine.toggleHook(claudeId, false), /no longer holds the saved recovery record/);
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.ok(editedStash.includes("hand-edited-backup"));
        assert.equal(fs.readFileSync(claudePath, "utf8"), original + "\n");
        assert.equal(fs.readFileSync(stashFile, "utf8"), editedStash);
      }

      for (const [label, tampered] of [["wiped", "[]\n"], ["corrupt", "{corrupt"]] as const) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-comp-reconcile-tampered-${label}-`);
        const claudePath = path.join(home, ".claude", "settings.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
        const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
        engine.toggleHook(noisyId, false);
        const origRename = fs.renameSync;
        let dropped = false;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (path.resolve(String(newPath)) === path.resolve(stashFile) && !dropped) {
            dropped = true;
            write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log"]));
            fs.writeFileSync(stashFile, tampered);
            throw new Error("simulated stash drop failure");
          }
          return origRename(oldPath, newPath);
        });
        try {
          assert.throws(
            () => engine.toggleHook(noisyId, true),
            (err: Error) =>
              /simulated stash drop failure.*rollback failed.*could not reconcile stashed hook record/.test(err.message) &&
              !err.message.includes("kept stashed record"),
            label,
          );
        } finally {
          t.mock.restoreAll();
        }
        assert.equal(dropped, true, label);
        assert.equal(fs.readFileSync(stashFile, "utf8"), tampered, label);
      }

      for (const mode of ["existing-file", "deleted-file"] as const) {
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-comp-wiped-stash-new-prot-${mode}-`);
        const claudePath = path.join(home, ".claude", "settings.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        if (mode === "deleted-file") write(".claude/other.txt", "keep\n");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], mode === "existing-file" ? ["echo log", "echo noisy"] : ["echo noisy"]));
        const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
        engine.toggleHook(noisyId, false);
        if (mode === "deleted-file") fs.rmSync(claudePath);
        const origRename = fs.renameSync;
        let dropped = false;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (path.resolve(String(newPath)) === path.resolve(stashFile) && !dropped) {
            dropped = true;
            if (mode === "deleted-file") fs.rmSync(claudePath);
            write(".grok/disabled-hooks", mode === "existing-file" ? "global/settings:pre_tool_use[0].hooks[1]\n" : "global/settings:pre_tool_use[0].hooks[0]\n");
            fs.writeFileSync(stashFile, "[]\n");
            throw new Error("simulated stash drop failure");
          }
          return origRename(oldPath, newPath);
        });
        try {
          assert.throws(
            () => engine.toggleHook(noisyId, true),
            /simulated stash drop failure.*rollback failed.*no longer holds the saved recovery record/,
            mode,
          );
        } finally {
          t.mock.restoreAll();
        }
        assert.equal(dropped, true, mode);
        assert.equal(fs.readFileSync(stashFile, "utf8"), "[]\n", mode);
        if (mode === "existing-file") assert.ok(fs.readFileSync(claudePath, "utf8").includes("echo noisy"), mode);
      }

      // Duplicate sibling recovery: a failed drop on one copy of [dup, dup] must not deadlock restoring the genuinely
      // missing sibling, while keeping the already-live copy blocked; stashing a hand-re-added copy must raise the
      // earlier entry's expected count so LIFO Restore restores both copies.
      for (const mode of ["single-toggle-newline", "restore-all-newline", "single-toggle-unreadable", "restore-all-unreadable"] as const) {
        const unreadableMode = mode.endsWith("-unreadable");
        const restoreAllMode = mode.startsWith("restore-all-");
        if (unreadableMode && process.getuid?.() === 0) continue;
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-dup-sibling-recovery-${mode}-`);
        const cursorPath = path.join(home, ".cursor", "hooks.json");
        const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo dup", "echo dup"]));
        write(".grok/disabled-hooks", "global/hooks:pre_tool_use[0].hooks[1]\n");
        const cursorHooks = engine.hooks().filter((h) => h.sourceFile === cursorPath && h.command === "echo dup").sort((a, b) => (a.hookIndex ?? 0) - (b.hookIndex ?? 0));
        const [firstId, secondId] = cursorHooks.map((h) => h.id);
        engine.toggleHook(secondId, false);
        engine.toggleHook(firstId, false);

        const origRename = fs.renameSync;
        let fails = 0;
        t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
          if (path.resolve(String(newPath)) === path.resolve(stashFile)) {
            fails += 1;
            if (fails === 1) {
              if (unreadableMode) fs.chmodSync(cursorPath, 0o000);
              else fs.appendFileSync(cursorPath, "\n");
            }
            throw new Error("persistent stash failure");
          }
          return origRename(oldPath, newPath);
        });
        try {
          assert.throws(() => engine.toggleHook(firstId, true), /persistent stash failure.*rollback failed/, mode);
        } finally {
          t.mock.restoreAll();
          if (unreadableMode) fs.chmodSync(cursorPath, 0o600);
        }
        const liveMid = (JSON.parse(fs.readFileSync(cursorPath, "utf8")) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command?: string }> }> } }).hooks.PreToolUse.flatMap((g) => g.hooks);
        assert.equal(liveMid.filter((h) => h.command === "echo dup").length, 1, mode);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [secondId, firstId], mode);
        assert.throws(() => engine.toggleHook(firstId, true), /already contains.*refusing to insert a duplicate copy/, mode);

        if (restoreAllMode) {
          const notices = engine.restore(true);
          assert.ok(notices.some((n) => n.includes("already contains") && n.includes("refusing to insert a duplicate copy")), mode);
        } else {
          engine.toggleHook(secondId, true);
        }
        const liveHooks = (JSON.parse(fs.readFileSync(cursorPath, "utf8")) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command?: string }> }> } }).hooks.PreToolUse.flatMap((g) => g.hooks);
        assert.equal(liveHooks.filter((h) => h.command === "echo dup").length, 2, mode);
        assert.deepEqual(activeTargets(independentGrokHooks(home)), ["cursor:hooks.json|pre_tool_use|echo dup"], mode);
        assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["cursor:hooks.json|pre_tool_use|echo dup"], mode);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [firstId], mode);
        assert.throws(() => engine.toggleHook(firstId, true), /already contains.*refusing to insert a duplicate copy/, mode);
      }

      {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-hand-readded-dup-lifo-");
        const claudePath = path.join(home, ".claude", "settings.json");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo dup"]));
        const id1 = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo dup")!.id;
        engine.toggleHook(id1, false);
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo dup"]));
        const id2 = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo dup" && h.states.some((s) => s.status === "on"))!.id;
        engine.toggleHook(id2, false);
        const notices = engine.restore(true);
        assert.equal(notices.some((n) => n.includes("already contains") || n.includes("could not")), false, notices.join(" | "));
        assert.equal(loadStashedHooks(homes.packdeck).length, 0);
        const liveHooks = (JSON.parse(fs.readFileSync(claudePath, "utf8")) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command?: string }> }> } }).hooks.PreToolUse.flatMap((g) => g.hooks);
        assert.equal(liveHooks.filter((h) => h.command === "echo dup").length, 2);
      }

      // Single Restore with a pre-existing redirected file must also distinguish a pre-mkdir beforeWrite edit
      // (genuinely off before mkdir) from a post-mkdir ensurePrivateStaging edit (staging-time change).
      for (const stage of ["beforeWrite", "ensurePrivateStaging"] as const) {
        let onWrite: ((file: string) => void) | undefined;
        const { home, homes, write, engine } = openFixture(t, `packdeck-compat-single-restore-late-hook-${stage}-`, (file) => { onWrite?.(file); });
        const claudePath = path.join(home, ".claude", "settings.json");
        const cursorDir = path.join(home, ".cursor");
        const cursorPath = path.join(cursorDir, "hooks.json");
        const hooksDir = path.join(home, ".grok", "hooks");
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]));
        write(".cursor/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo cursor-only"]));
        fs.mkdirSync(hooksDir, { recursive: true });
        fs.symlinkSync("../../.cursor/../.claude/settings.json", path.join(hooksDir, "linked.json"));
        write(".grok/disabled-hooks", "global/settings:post_tool_use[0].hooks[0]\n");

        const cursorId = engine.hooks().find((h) => h.sourceFile === cursorPath && h.command === "echo cursor-only")!.id;
        engine.toggleHook(cursorId, false);
        fs.rmSync(cursorDir, { recursive: true });

        const addPostToolUse = () => {
          const doc = JSON.parse(fs.readFileSync(claudePath, "utf8")) as { theme?: string; hooks: Record<string, unknown> };
          doc.hooks.PostToolUse = [{ matcher: "Shell", hooks: [{ type: "command", command: "echo late-post" }] }];
          fs.writeFileSync(claudePath, JSON.stringify(doc, null, 2) + "\n");
        };
        const origEnsure = settingsAclOps.ensurePrivateStaging;
        let injected = false;
        if (stage === "beforeWrite") {
          onWrite = (file) => {
            if (file === cursorPath && !injected) {
              injected = true;
              addPostToolUse();
            }
          };
        } else {
          settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
            if (sourceFile === cursorPath && !injected) {
              injected = true;
              addPostToolUse();
            }
            return origEnsure(sourceFile, target, identity, links);
          };
        }
        try {
          const expectedErr = stage === "beforeWrite"
            ? /global\/settings:post_tool_use\[0\]\.hooks\[0\].*shifting off echo late-post/
            : /changed while Packdeck was staging.*kept .*\.cursor so another hook does not go off in Grok Build/;
          assert.throws(() => engine.toggleHook(cursorId, true), expectedErr, stage);
        } finally {
          settingsAclOps.ensurePrivateStaging = origEnsure;
        }
        assert.equal(injected, true, stage);
        assert.equal(fs.existsSync(cursorPath), false, stage);
        assert.equal(fs.existsSync(cursorDir), stage === "ensurePrivateStaging", stage);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [cursorId], stage);
        if (stage === "beforeWrite") {
          assert.deepEqual(disabledTargets(independentGrokHooks(home)), ["claude:settings.json|post_tool_use|echo late-post"], stage);
          assert.deepEqual(activeTargets(independentGrokHooks(home)), ["claude:settings.json|pre_tool_use|echo claude-only"], stage);
        } else {
          assert.deepEqual(disabledTargets(independentGrokHooks(home)), [], stage);
          assert.deepEqual(
            activeTargets(independentGrokHooks(home)),
            ["grok:linked.json|post_tool_use|echo late-post", "grok:linked.json|pre_tool_use|echo claude-only"],
            stage,
          );
        }
      }

      // When ~/.grok cannot be opened (chmod 0o000) and Restore leaves ~/.grok out, Restore must still restore
      // unrelated agents' stashed hooks (such as ~/.codex/hooks.json) while continuing to refuse restoring
      // Grok Build compatibility files (~/.claude/settings.json) whose disabled-hooks cannot be read.
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const { home, homes, write, engine } = openFixture(t, "packdeck-compat-closed-grok-restore-");
        const grokDir = path.join(home, ".grok");
        const codexPath = path.join(home, ".codex", "hooks.json");
        const claudePath = path.join(home, ".claude", "settings.json");
        const origCodex = makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]);
        const origClaude = makeGroupJson(COMPAT_FILES[0], ["echo claude-only"]);
        write(".grok/hooks/extra.json", makeGroupJson(COMPAT_FILES[0], ["echo grok-only"]));
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");
        write(".codex/hooks.json", origCodex);
        write(".claude/settings.json", origClaude);
        const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
        const claudeId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo claude-only")!.id;
        engine.toggleHook(codexId, false);
        engine.toggleHook(claudeId, false);
        const stashedClaude = fs.readFileSync(claudePath, "utf8");
        fs.chmodSync(grokDir, 0o000);
        try {
          const notices = engine.restore(true);
          assert.equal(fs.readFileSync(codexPath, "utf8"), origCodex);
          assert.equal(fs.readFileSync(claudePath, "utf8"), stashedClaude);
          assert.ok(
            notices.some((line) => line.includes(claudePath) && line.includes("disabled-hooks could not be read")),
            notices.join(" | "),
          );
          assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [claudeId]);
        } finally {
          fs.chmodSync(grokDir, 0o755);
        }
      }

      // restorePlan() (restore --dry-run) must agree with real restore() for compatibility-file stashes both when
      // ~/.grok/disabled-hooks blocks restoration (kept, zero writes) and when Restore clears a journaled compat
      // or disabled-hooks entry first (returned).
      {
        const { home, write, engine } = openFixture(t, "packdeck-compat-restore-plan-");
        const claudePath = path.join(home, ".claude", "settings.json");
        const origClaude = makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]);
        write(".claude/settings.json", origClaude);
        const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
        engine.toggleHook(logId, false);
        const stashedClaude = fs.readFileSync(claudePath, "utf8");
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[0]\n");

        const plan = engine.restorePlan();
        assert.equal(fs.readFileSync(claudePath, "utf8"), stashedClaude);
        const kept = plan.changes.find((c) => c.group === "kept" && c.file === claudePath);
        assert.ok(kept && /global\/settings:pre_tool_use\[0\]\.hooks\[0\]/.test(kept.reason ?? ""), JSON.stringify(plan.changes));
        let done: ReturnType<typeof engine.restorePlan> | undefined;
        engine.restore(false, { expect: plan.sha256, done: (told) => { done = told; } });
        assert.deepEqual(done?.changes, plan.changes);
        assert.equal(fs.readFileSync(claudePath, "utf8"), stashedClaude);
      }
    }
  }
});

test("spec check replay: recovery orders from written finite-state spec against the real engine", (t) => {
  // Replays two of the five reachability witnesses (goodCleanCommit, goodCleanUndo) and both batch-undo and
  // compensation-staging variants of the spec-discovered counterexample (spec-break-reconcile-drops-late-prot)
  // from evidence/recovery-order-spec.txt against the real Packdeck engine. The remaining three witnesses
  // (goodUndoSavedProt, goodNewlineNoDup, goodPersistentFailKeptOff) and five spec-break orders
  // (spec-break-skip-backup-confirm, spec-break-remove-before-saving-prot,
  // spec-break-skip-comp-reconcile-and-replay-guard, spec-break-skip-staging-grok-confirm,
  // spec-break-clobber-tampered-stash) are covered in the preceding example test (undo-save-prot,
  // comp-live-newline, forward-off-tampered-stash, comp-corrupt-stash-keeps-live, simultaneous-off-edit,
  // comp-reconcile-tampered, and comp-wiped-stash-new-prot). The spec covers one target hook per file
  // (multi-hook same-file batches are covered by lifo-reconcile-prot and partial-undo-disabled-dup above).

  // 1. Good witness: clean batch Restore commits and drops stash.
  {
    const { home, homes, write, engine } = openFixture(t, "packdeck-spec-replay-clean-commit-");
    const claudePath = path.join(home, ".claude", "settings.json");
    const codexPath = path.join(home, ".codex", "hooks.json");
    write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
    write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
    const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
    const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
    engine.toggleHook(noisyId, false);
    engine.toggleHook(codexId, false);
    engine.switchNamedHooks([noisyId, codexId], true);
    assert.equal(loadStashedHooks(homes.packdeck).length, 0);
    assert.ok(fs.readFileSync(claudePath, "utf8").includes("echo noisy"));
  }

  // 2. Good witness: clean batch undo after sibling failure puts settings and stash back cleanly.
  {
    let onWrite: ((file: string) => void) | undefined;
    const { home, homes, write, engine } = openFixture(t, "packdeck-spec-replay-clean-undo-", (file) => { onWrite?.(file); });
    const claudePath = path.join(home, ".claude", "settings.json");
    const codexPath = path.join(home, ".codex", "hooks.json");
    write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
    write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
    const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
    const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
    engine.toggleHook(noisyId, false);
    engine.toggleHook(codexId, false);
    const beforeClaude = fs.readFileSync(claudePath, "utf8");
    onWrite = (file) => { if (file === codexPath) throw new Error("sibling failed"); };
    assert.throws(() => engine.switchNamedHooks([noisyId, codexId], true), /sibling failed/);
    assert.equal(fs.readFileSync(claudePath, "utf8"), beforeClaude);
    assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [noisyId, codexId]);
  }

  // 3. Spec-discovered counterexample (spec-break-reconcile-drops-late-prot):
  //    batch-restore -> step0-restore-H -> ext:delete-hook + ext:add-grok-off-line -> sibling fails ->
  //    undo refuses modified file -> reconcile MUST capture the live Grok off line on the kept stash entry
  //    so switching log off and retrying Restore refuses rather than running H uncovered.
  {
    let onWrite: ((file: string) => void) | undefined;
    const { home, homes, write, engine } = openFixture(t, "packdeck-spec-replay-delete-and-off-line-", (file) => { onWrite?.(file); });
    const claudePath = path.join(home, ".claude", "settings.json");
    const codexPath = path.join(home, ".codex", "hooks.json");
    write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
    write(".codex/hooks.json", makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]));
    const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
    const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
    const codexId = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!.id;
    engine.toggleHook(noisyId, false);
    engine.toggleHook(codexId, false);

    onWrite = (file) => {
      if (file === codexPath) {
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log"]) + "\n");
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
        throw new Error("sibling failed");
      }
    };
    assert.throws(() => engine.switchNamedHooks([noisyId, codexId], true), /sibling failed.*settings\.json changed.*kept stashed record/);
    assert.equal(
      loadStashedHooks(homes.packdeck).find((e) => e.id === noisyId)?.grokDisabledLine,
      "global/settings:pre_tool_use[0].hooks[1]",
    );
    onWrite = undefined;
    engine.toggleHook(logId, false);
    assert.throws(
      () => engine.toggleHook(noisyId, true),
      /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*global\/settings:pre_tool_use\[0\]\.hooks\[0\] where Grok Build would run it/,
    );
  }

  // 4. Spec-discovered counterexample (compensation staging):
  //    single-restore -> publish H -> drop-stash fails -> during comp staging, ext:delete-hook + ext:add-grok-off-line ->
  //    comp refuses at confirm -> reconcile captures live Grok off line on retained stash entry.
  {
    const { home, homes, write, engine } = openFixture(t, "packdeck-spec-replay-comp-staging-delete-and-off-");
    const claudePath = path.join(home, ".claude", "settings.json");
    const stashFile = path.join(homes.packdeck, "disabled-hooks.json");
    write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log", "echo noisy"]));
    const logId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo log")!.id;
    const noisyId = engine.hooks().find((h) => h.sourceFile === claudePath && h.command === "echo noisy")!.id;
    engine.toggleHook(noisyId, false);

    const origRename = fs.renameSync;
    const origEnsure = settingsAclOps.ensurePrivateStaging;
    let dropFailed = false;
    let mutatedDuringComp = false;
    t.mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
      if (path.resolve(String(newPath)) === path.resolve(stashFile) && !dropFailed) {
        dropFailed = true;
        throw new Error("simulated drop failure");
      }
      return origRename(oldPath, newPath);
    });
    settingsAclOps.ensurePrivateStaging = (sourceFile, target, identity, links) => {
      if (dropFailed && sourceFile === claudePath && !mutatedDuringComp) {
        mutatedDuringComp = true;
        write(".claude/settings.json", makeGroupJson(COMPAT_FILES[0], ["echo log"]) + "\n");
        write(".grok/disabled-hooks", "global/settings:pre_tool_use[0].hooks[1]\n");
      }
      return origEnsure(sourceFile, target, identity, links);
    };
    try {
      assert.throws(() => engine.toggleHook(noisyId, true), /simulated drop failure.*rollback failed.*settings\.json changed.*kept stashed record/);
    } finally {
      settingsAclOps.ensurePrivateStaging = origEnsure;
      t.mock.restoreAll();
    }
    assert.equal(mutatedDuringComp, true);
    assert.equal(
      loadStashedHooks(homes.packdeck).find((e) => e.id === noisyId)?.grokDisabledLine,
      "global/settings:pre_tool_use[0].hooks[1]",
    );
    engine.toggleHook(logId, false);
    assert.throws(
      () => engine.toggleHook(noisyId, true),
      /global\/settings:pre_tool_use\[0\]\.hooks\[1\].*global\/settings:pre_tool_use\[0\]\.hooks\[0\] where Grok Build would run it/,
    );
  }
});

test("bounded check: left-out ~/.grok (emptied, linked-emptied, linked-missing, linked-parent-missing, waiting-record; and plain-missing on Restore) stops compat hook switches and Restore across all three compat files while unrelated hooks still work and recovery honors real disabled-hooks", (t) => {
  const junction = (target: string, place: string) =>
    fs.symlinkSync(target, place, process.platform === "win32" ? "junction" : "dir");
  const subagent = "---\nname: helper\ndescription: Helper subagent.\n---\nHelp.\n";
  const codexOriginal = makeGroupJson(COMPAT_FILES[2], ["echo codex-only"]);

  type LeftOutMode =
    | "emptied"
    | "linked-emptied"
    | "linked-missing"
    | "linked-parent-missing"
    | "plain-missing"
    | "waiting-record";
  const MODES: readonly LeftOutMode[] = [
    "emptied",
    "linked-emptied",
    "linked-missing",
    "linked-parent-missing",
    "plain-missing",
    "waiting-record",
  ];

  const setupCase = (
    spec: (typeof COMPAT_FILES)[number],
    mode: LeftOutMode,
    commands: readonly string[],
    disabledLine?: string,
  ) => {
    const ctx = commandHome(t, `packdeck-compat-leftout-${mode}-${spec.stem}-`);
    process.env.PACKDECK_GROK_SYSTEM_DIR = path.join(ctx.home, "etc-grok");
    const base = homesFromEnv(process.env, ctx.home);
    const media = path.join(ctx.home, "media");
    const disk = path.join(media, "disk");
    const away = path.join(ctx.home, "drive-away");
    let grokHome = base.grok;
    let expectedLeftOutPath = grokHome;
    if (mode === "linked-emptied" || mode === "linked-missing") {
      fs.rmSync(grokHome, { recursive: true, force: true });
      fs.mkdirSync(path.join(disk, "grok"), { recursive: true });
      fs.writeFileSync(path.join(media, "readme.txt"), "mount root\n");
      junction(path.join(disk, "grok"), grokHome);
      expectedLeftOutPath = grokHome;
    } else if (mode === "linked-parent-missing") {
      fs.rmSync(grokHome, { recursive: true, force: true });
      const dotfiles = path.join(ctx.home, "dotfiles");
      fs.mkdirSync(path.join(disk, "dotfiles", "grok"), { recursive: true });
      fs.writeFileSync(path.join(media, "readme.txt"), "mount root\n");
      junction(path.join(disk, "dotfiles"), dotfiles);
      grokHome = path.join(dotfiles, "grok");
      expectedLeftOutPath = dotfiles;
    } else {
      fs.mkdirSync(grokHome, { recursive: true });
    }
    const homes = grokHome === base.grok
      ? base
      : {
          ...base,
          grok: grokHome,
          skillRoots: base.skillRoots.map((root) => (root.id === "grok" ? { ...root, path: path.join(grokHome, "skills") } : root)),
        };
    for (const dir of [homes.claude, homes.cursor!, homes.codex]) fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(grokHome, "agents"), { recursive: true });
    fs.writeFileSync(path.join(grokHome, "agents", "helper.md"), subagent);
    if (disabledLine) fs.writeFileSync(path.join(grokHome, "disabled-hooks"), `${disabledLine}\n`);
    const compatPath = path.join(ctx.home, spec.rel);
    const codexPath = path.join(ctx.home, ".codex", "hooks.json");
    const compatOriginal = makeGroupJson(spec, commands);
    ctx.write(spec.rel, compatOriginal);
    ctx.write(".codex/hooks.json", codexOriginal);

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [ctx.home], registerWithCli: false });
    // Record a real Grok Build write in state.json so emptied/missing ~/.grok is left out instead of treated as never used.
    const helper = engine.agents({ harness: "grok" }).find((a) => a.name === "helper")!;
    engine.toggleAgent(helper.id, false, "grok");

    const disabledFile = path.join(grokHome, "disabled-hooks");
    const expectedReason =
      mode === "emptied" || mode === "linked-emptied"
        ? `Packdeck found ${expectedLeftOutPath} empty`
        : mode === "linked-missing" || mode === "linked-parent-missing" || mode === "plain-missing"
          ? `Packdeck found ${expectedLeftOutPath} missing`
          : `Packdeck still has to put back what a stopped change wrote in ${grokHome}, and that folder is gone or is another one now`;
    const expectedMessage = `${disabledFile} could not be read (${expectedReason}), so Packdeck cannot check whether editing ${compatPath} would shift a disabled hook`;

    const leaveOut = <T,>(fn: () => T): T => {
      if (mode === "waiting-record") {
        fs.renameSync(grokHome, away);
        fs.mkdirSync(grokHome);
        try {
          return leavingOut(
            [{ path: grokHome, error: Object.assign(new Error("replaced"), { code: "ENOENT" }), record: path.join(homes.packdeck, ".plugin-waiting.json") }],
            fn,
          );
        } finally {
          assert.deepEqual(fs.readdirSync(grokHome), [], `${mode} ${spec.rel} wrote into replaced grok`);
          fs.rmdirSync(grokHome);
          fs.renameSync(away, grokHome);
        }
      }
      if (mode === "emptied") {
        fs.renameSync(grokHome, away);
        fs.mkdirSync(grokHome);
        try {
          return fn();
        } finally {
          assert.deepEqual(fs.readdirSync(grokHome), [], `${mode} ${spec.rel} wrote into emptied grok`);
          fs.rmdirSync(grokHome);
          fs.renameSync(away, grokHome);
        }
      }
      if (mode === "plain-missing") {
        fs.renameSync(grokHome, away);
        try {
          return fn();
        } finally {
          assert.equal(fs.lstatSync(grokHome, { throwIfNoEntry: false }), undefined, `${mode} ${spec.rel} recreated grok`);
          fs.renameSync(away, grokHome);
        }
      }
      fs.renameSync(disk, away);
      if (mode === "linked-emptied") fs.mkdirSync(disk);
      try {
        return fn();
      } finally {
        if (mode === "linked-emptied") {
          assert.deepEqual(fs.readdirSync(disk), [], `${mode} ${spec.rel} wrote into emptied drive`);
          fs.rmdirSync(disk);
        } else {
          assert.equal(fs.lstatSync(disk, { throwIfNoEntry: false }), undefined, `${mode} ${spec.rel} recreated drive`);
        }
        fs.renameSync(away, disk);
      }
    };

    return { home: ctx.home, homes, engine, grokHome, compatPath, codexPath, compatOriginal, disabledFile, expectedMessage, leaveOut };
  };

  for (const spec of COMPAT_FILES) {
    const disLine = `global/${spec.stem}:pre_tool_use[0].hooks[1]`;
    for (const mode of MODES) {
      // foldersToLeaveOut leaves out a plainly missing ~/.grok only for Restore (not switches), so switches are checked
      // for the five modes that leave ~/.grok out during switches, while Restore and restorePlan are checked for all six.
      const switchesLeaveOut = mode !== "plain-missing";

      // 1. Switch-off + single/batch/app refusal while ~/.grok is left out (with a real disabled-hooks entry waiting on the drive),
      //    unrelated Codex hook still switches, and recovery still enforces the real disabled-hooks entry.
      if (switchesLeaveOut) {
        const { homes, engine, compatPath, codexPath, compatOriginal, expectedMessage, leaveOut } = setupCase(spec, mode, ["echo h0", "echo h1"], disLine);
        const h0 = engine.hooks().find((h) => h.sourceFile === compatPath && h.command === "echo h0")!;
        const codexHook = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!;

        leaveOut(() => {
          assert.throws(() => engine.toggleHook(h0.id, false), { message: expectedMessage }, `off ${mode} ${spec.rel}`);
          assert.throws(() => engine.toggleHooksMany([{ id: h0.id, enabled: false }]), { message: expectedMessage }, `many off ${mode} ${spec.rel}`);
          assert.throws(
            () => engine.switchNamedHooks([codexHook.id, h0.id], false),
            { message: `${h0.id} cannot be switched: ${expectedMessage}; nothing was switched` },
            `batch off ${mode} ${spec.rel}`,
          );
          assert.equal(fs.readFileSync(compatPath, "utf8"), compatOriginal);
          assert.equal(fs.readFileSync(codexPath, "utf8"), codexOriginal);
          assert.deepEqual(loadStashedHooks(homes.packdeck), []);

          // Unrelated Codex hook switches off and back on cleanly while ~/.grok is left out.
          assert.equal(engine.toggleHook(codexHook.id, false).changed, true, `codex off ${mode} ${spec.rel}`);
          assert.equal(engine.toggleHook(codexHook.id, true).changed, true, `codex on ${mode} ${spec.rel}`);
          assert.equal(fs.readFileSync(codexPath, "utf8"), codexOriginal);
        });

        // Once ~/.grok returns, its real disabled-hooks entry still stops shifting echo h1.
        assert.throws(() => engine.toggleHook(h0.id, false), new RegExp(`${disLine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*shift`), `post-return shift ${mode} ${spec.rel}`);
        assert.equal(fs.readFileSync(compatPath, "utf8"), compatOriginal);
      }

      // 2. Pre-stashed compat + Codex hooks: switch-on (when switches leave ~/.grok out), restorePlan() (--dry-run),
      //    and restore(true) keep compat hook stashed with the exact disabled-hooks refusal while restoring Codex,
      //    then recover cleanly once ~/.grok returns.
      {
        const { homes, engine, grokHome, compatPath, codexPath, compatOriginal, expectedMessage, leaveOut } = setupCase(spec, mode, ["echo h0", "echo h1"]);
        const h0 = engine.hooks().find((h) => h.sourceFile === compatPath && h.command === "echo h0")!;
        const codexHook = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!;
        engine.toggleHook(h0.id, false);
        engine.toggleHook(codexHook.id, false);
        const stashedCompat = fs.readFileSync(compatPath, "utf8");
        const stashedCodex = fs.readFileSync(codexPath, "utf8");
        // Write a real disabled-hooks line on the drive before it goes away: if Restore had wrongly restored h0 while
        // away, it would have shifted or unmasked hooks once the drive returned.
        fs.writeFileSync(path.join(grokHome, "disabled-hooks"), `${disLine}\n`);

        leaveOut(() => {
          if (switchesLeaveOut) {
            assert.throws(() => engine.toggleHook(h0.id, true), { message: expectedMessage }, `on ${mode} ${spec.rel}`);
            assert.throws(() => engine.toggleHooksMany([{ id: h0.id, enabled: true }]), { message: expectedMessage }, `many on ${mode} ${spec.rel}`);
            assert.throws(
              () => engine.switchNamedHooks([codexHook.id, h0.id], true),
              { message: `${h0.id} cannot be switched: ${expectedMessage}; nothing was switched` },
              `batch on ${mode} ${spec.rel}`,
            );
            assert.equal(fs.readFileSync(compatPath, "utf8"), stashedCompat);
            assert.equal(fs.readFileSync(codexPath, "utf8"), stashedCodex);
          }

          const plan = engine.restorePlan();
          const keptCompat = plan.changes.find((c) => c.group === "kept" && c.file === compatPath);
          assert.ok(keptCompat && keptCompat.reason?.includes("disabled-hooks could not be read"), `plan kept ${mode} ${spec.rel}: ${JSON.stringify(plan.changes)}`);
          assert.equal(fs.readFileSync(compatPath, "utf8"), stashedCompat);
          assert.equal(fs.readFileSync(codexPath, "utf8"), stashedCodex);

          let done: ReturnType<typeof engine.restorePlan> | undefined;
          const notices = engine.restore(true, { expect: plan.sha256, done: (told) => { done = told; } });
          assert.deepEqual(done?.changes, plan.changes, `plan vs restore ${mode} ${spec.rel}`);
          assert.ok(notices.some((line) => line.includes(compatPath) && line.includes(expectedMessage)), `restore notice ${mode} ${spec.rel}: ${notices.join(" | ")}`);
          assert.equal(fs.readFileSync(codexPath, "utf8"), codexOriginal, `codex restored ${mode} ${spec.rel}`);
          assert.equal(fs.readFileSync(compatPath, "utf8"), stashedCompat, `compat stayed stashed ${mode} ${spec.rel}`);
          assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [h0.id], `stash kept ${mode} ${spec.rel}`);
        });

        // Once ~/.grok returns with disLine (pre_tool_use[0].hooks[1]), restoring h0 (at index 0, shifting h1 onto index 1)
        // is STILL blocked by the real disabled-hooks entry, proving no shift occurred while away.
        assert.throws(() => engine.toggleHook(h0.id, true), new RegExp(`${disLine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*shift`), `post-return restore shift ${mode} ${spec.rel}`);
        // Once disabled-hooks is clear, Restore recovers the compat file byte-for-byte and empties the stash.
        fs.rmSync(path.join(grokHome, "disabled-hooks"));
        const recovered = engine.restore(true);
        assert.equal(recovered.some((line) => line.includes("disabled-hooks could not be read")), false, recovered.join(" | "));
        assert.equal(fs.readFileSync(compatPath, "utf8"), compatOriginal);
        assert.deepEqual(loadStashedHooks(homes.packdeck), []);
      }
    }

    // 3. Create-on-restore (stashed file removed on disk inside a non-empty folder so createdPlaces is non-empty): batch and single Restore still stop.
    {
      const { homes, engine, compatPath, codexPath, compatOriginal, expectedMessage, leaveOut } = setupCase(spec, "emptied", ["echo only"]);
      fs.writeFileSync(path.join(path.dirname(compatPath), "keep.txt"), "keep\n");
      fs.writeFileSync(path.join(path.dirname(codexPath), "keep.txt"), "keep\n");
      const only = engine.hooks().find((h) => h.sourceFile === compatPath && h.command === "echo only")!;
      const codexHook = engine.hooks().find((h) => h.sourceFile === codexPath && h.command === "echo codex-only")!;
      engine.toggleHook(only.id, false);
      engine.toggleHook(codexHook.id, false);
      fs.rmSync(compatPath);
      fs.rmSync(codexPath);

      leaveOut(() => {
        assert.throws(() => engine.toggleHook(only.id, true), { message: expectedMessage }, `create on ${spec.rel}`);
        assert.throws(
          () => engine.switchNamedHooks([codexHook.id, only.id], true),
          { message: `${only.id} cannot be switched: ${expectedMessage}; nothing was switched` },
          `create batch ${spec.rel}`,
        );
        assert.equal(fs.existsSync(compatPath), false);
        assert.equal(fs.existsSync(codexPath), false);

        const plan = engine.restorePlan();
        assert.ok(plan.changes.some((c) => c.group === "kept" && c.file === compatPath && c.reason?.includes("disabled-hooks could not be read")), spec.rel);
        const notices = engine.restore(true, { expect: plan.sha256 });
        assert.ok(notices.some((line) => line.includes(compatPath) && line.includes(expectedMessage)), notices.join(" | "));
        assert.deepEqual(JSON.parse(fs.readFileSync(codexPath, "utf8")).hooks, JSON.parse(codexOriginal).hooks);
        assert.equal(fs.existsSync(compatPath), false);
        assert.deepEqual(loadStashedHooks(homes.packdeck).map((e) => e.id), [only.id]);
      });

      const recovered = engine.restore(true);
      assert.equal(recovered.some((line) => line.includes("disabled-hooks could not be read")), false, recovered.join(" | "));
      assert.equal(fs.existsSync(compatPath), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(compatPath, "utf8")).hooks, JSON.parse(compatOriginal).hooks);
      assert.deepEqual(loadStashedHooks(homes.packdeck), []);
    }

    // 4. Negative controls: an empty or missing ~/.grok with NOTHING on record in Packdeck is not left out, so compat hooks switch and restore cleanly.
    for (const unrecorded of ["empty", "missing"] as const) {
      const { home, homes, write, engine } = openFixture(t, `packdeck-compat-unrecorded-${unrecorded}-${spec.stem}-`);
      if (unrecorded === "missing") fs.rmSync(homes.grok, { recursive: true, force: true });
      const compatPath = path.join(home, spec.rel);
      const compatOriginal = makeGroupJson(spec, ["echo h0", "echo h1"]);
      write(spec.rel, compatOriginal);
      const h0 = engine.hooks().find((h) => h.sourceFile === compatPath && h.command === "echo h0")!;
      assert.equal(engine.toggleHook(h0.id, false).changed, true, `${unrecorded} off ${spec.rel}`);
      assert.equal(engine.toggleHook(h0.id, true).changed, true, `${unrecorded} on ${spec.rel}`);
      assert.equal(fs.readFileSync(compatPath, "utf8"), compatOriginal);
      engine.toggleHook(h0.id, false);
      const notices = engine.restore(true);
      assert.equal(notices.some((line) => line.includes("disabled-hooks could not be read")), false, notices.join(" | "));
      assert.equal(fs.readFileSync(compatPath, "utf8"), compatOriginal);
      assert.deepEqual(loadStashedHooks(homes.packdeck), []);
    }
  }
});
