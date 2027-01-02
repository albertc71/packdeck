// Rule: Switching any hook off or on in Packdeck leaves every other hook's saved guardrails listed under that hook
// (and keeps the switched hook's own saved guardrails under it), and never shows one hook's guardrails under another.
// Unchecked: switching two identical hooks off and back on in non-reverse order, or around a hand edit of the settings
// file, where restore order itself can still swap identical hooks' IDs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { previewHookGuardrails, verifyHookGuardrails } from "../src/hook-runner.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { HarnessId, HookRecord } from "../src/types.ts";
import { plainFolder } from "./scratch-folder.ts";

function write(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, mode !== undefined ? { mode } : undefined);
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function openEnv(t: TestContext, prefix = "packdeck-guardrail-switch-") {
  const root = plainFolder(prefix);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const homes = { ...defaultHomes(home), grokSystem: path.join(root, "etc-grok") };
  for (const dir of [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok, homes.copilot!, homes.cursor!, homes.kimi!, homes.opencode!]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: entityAllowRoots(homes),
    registerWithCli: false,
  });
  return { root, home, homes, engine };
}

function guardScript(markerFile: string, tag: string, denyCmd: string): string {
  return [
    'import fs from "node:fs";',
    'const input = JSON.parse(fs.readFileSync(0, "utf8"));',
    `fs.appendFileSync(${JSON.stringify(markerFile)}, ${JSON.stringify(tag)} + ":" + (input.tool_input?.command ?? "") + "\\n");`,
    `process.exit(input.tool_input?.command === ${JSON.stringify(denyCmd)} ? 2 : 0);`,
  ].join("\n") + "\n";
}

function legacyV1Key(hook: HookRecord, grokName?: string): string {
  return sha256(JSON.stringify([
    hook.rootId, hook.sourceFile, hook.groupName, hook.partId, hook.rawEvent ?? hook.event, hook.matcher,
    hook.groupIndex, hook.hookIndex, grokName, hook.kind, hook.command, hook.argv,
  ]));
}

function legacyGrokNameFor(hook: HookRecord): string | undefined {
  if (hook.rootId !== "grok") return undefined;
  const rawEvent = hook.rawEvent ?? hook.event;
  const gi = hook.groupIndex ?? 0;
  const hi = hook.hookIndex ?? 0;
  if (hook.storage === "inline-json") {
    const stem = path.basename(hook.sourceFile, path.extname(hook.sourceFile));
    return `global/${stem}:${rawEvent}[${gi}].hooks[${hi}]`;
  }
  return `config.toml:${rawEvent}[${gi}].hooks[${hi}]`;
}

interface LayoutSpec {
  name: string;
  harness: HarnessId;
  identical: boolean;
  setup: (env: ReturnType<typeof openEnv>) => { file: string; text: string };
}

function buildLayouts(): LayoutSpec[] {
  const mkScript = (env: ReturnType<typeof openEnv>, name: string) => {
    const p = path.join(env.root, "scripts", name);
    write(p, "process.exit(0);\n");
    return `${JSON.stringify(process.execPath)} ${JSON.stringify(p)}`;
  };
  return [
    {
      name: "grok config.toml: Bash group then unfiltered group (same script)",
      harness: "grok",
      identical: false,
      setup: (env) => {
        const cmd = mkScript(env, "check.mjs");
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ' + JSON.stringify(cmd) + "\ntimeout = 11\n",
          '[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ' + JSON.stringify(cmd) + "\ntimeout = 22\n",
        ].join("\n");
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "grok config.toml: 3 distinct groups (Bash, Read, unfiltered)",
      harness: "grok",
      identical: false,
      setup: (env) => {
        const cmd = mkScript(env, "check.mjs");
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ' + JSON.stringify(cmd) + "\ntimeout = 11\n",
          '[[hooks.PreToolUse]]\nmatcher = "Read"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ' + JSON.stringify(cmd) + "\ntimeout = 22\n",
          '[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ' + JSON.stringify(cmd) + "\ntimeout = 33\n",
        ].join("\n");
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "grok config.toml: 2 hooks inside 1 nested-table group after a prompt hook",
      harness: "grok",
      identical: false,
      setup: (env) => {
        const cmdA = mkScript(env, "a.mjs");
        const cmdB = mkScript(env, "b.mjs");
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
          '[[hooks.PreToolUse.hooks]]\ntype = "prompt"\nprompt = "review"\n',
          `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmdA)}\ntimeout = 11\n`,
          `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmdB)}\ntimeout = 22\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "grok config.toml: 2 hooks inside 1 inline-array group",
      harness: "grok",
      identical: false,
      setup: (env) => {
        const cmdA = mkScript(env, "a.mjs");
        const cmdB = mkScript(env, "b.mjs");
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          '[[hooks.PreToolUse]]',
          'matcher = "Bash"',
          `hooks = [{ type = "command", command = ${JSON.stringify(cmdA)}, timeout = 11 }, { type = "command", command = ${JSON.stringify(cmdB)}, timeout = 22 }]`,
          "",
        ].join("\n");
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "grok config.toml: 2 identical hooks across groups",
      harness: "grok",
      identical: true,
      setup: (env) => {
        const cmd = mkScript(env, "check.mjs");
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "grok config.toml: 3 identical hooks across groups",
      harness: "grok",
      identical: true,
      setup: (env) => {
        const cmd = mkScript(env, "check.mjs");
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
          `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 33\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "grok config.toml: 2 identical hooks inside 1 nested-table group",
      harness: "grok",
      identical: true,
      setup: (env) => {
        const cmd = mkScript(env, "check.mjs");
        const file = path.join(env.homes.grok, "config.toml");
        const text = [
          '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
          `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 11\n`,
          `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\ntimeout = 22\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "grok hooks/guard.json: 2 distinct groups",
      harness: "grok",
      identical: false,
      setup: (env) => {
        const cmdA = mkScript(env, "a.mjs");
        const cmdB = mkScript(env, "b.mjs");
        const file = path.join(env.homes.grok, "hooks", "guard.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: cmdA, timeout: 11 }] },
              { matcher: "", hooks: [{ type: "command", command: cmdB, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "claude settings.json: 3 distinct groups",
      harness: "claude",
      identical: false,
      setup: (env) => {
        const cmdA = mkScript(env, "a.mjs");
        const cmdB = mkScript(env, "b.mjs");
        const cmdC = mkScript(env, "c.mjs");
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: cmdA, timeout: 11 }] },
              { matcher: "Write", hooks: [{ type: "command", command: cmdB, timeout: 22 }] },
              { hooks: [{ type: "command", command: cmdC, timeout: 33 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "claude settings.json: 3 distinct hooks inside 1 group (hookIndex shifts)",
      harness: "claude",
      identical: false,
      setup: (env) => {
        const cmdA = mkScript(env, "a.mjs");
        const cmdB = mkScript(env, "b.mjs");
        const cmdC = mkScript(env, "c.mjs");
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  { type: "command", command: cmdA, timeout: 11 },
                  { type: "command", command: cmdB, timeout: 22 },
                  { type: "command", command: cmdC, timeout: 33 },
                ],
              },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "claude settings.json: flat entry followed by grouped entry (same script)",
      harness: "claude",
      identical: true,
      setup: (env) => {
        const cmd = mkScript(env, "check.mjs");
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { type: "command", command: cmd, timeout: 11 },
              { hooks: [{ type: "command", command: cmd, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "claude settings.json: 2 identical hooks inside 1 group",
      harness: "claude",
      identical: true,
      setup: (env) => {
        const cmd = mkScript(env, "check.mjs");
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  { type: "command", command: cmd, timeout: 11 },
                  { type: "command", command: cmd, timeout: 22 },
                ],
              },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "claude settings.json: 3 identical hooks across groups",
      harness: "claude",
      identical: true,
      setup: (env) => {
        const cmd = mkScript(env, "check.mjs");
        const file = path.join(env.homes.claude, "settings.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
              { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 33 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "codex hooks.json: 2 distinct groups",
      harness: "codex",
      identical: false,
      setup: (env) => {
        const cmdA = mkScript(env, "a.mjs");
        const cmdB = mkScript(env, "b.mjs");
        const file = path.join(env.homes.codex, "hooks.json");
        const text = JSON.stringify({
          hooks: {
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: cmdA, timeout: 11 }] },
              { matcher: "", hooks: [{ type: "command", command: cmdB, timeout: 22 }] },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "cursor hooks.json: 2 hooks inside 1 group",
      harness: "cursor",
      identical: false,
      setup: (env) => {
        const cmdA = mkScript(env, "a.mjs");
        const cmdB = mkScript(env, "b.mjs");
        const file = path.join(env.homes.cursor!, "hooks.json");
        const text = JSON.stringify({
          hooks: {
            beforeShellExecution: [
              {
                hooks: [
                  { type: "command", command: cmdA, timeout: 11 },
                  { type: "command", command: cmdB, timeout: 22 },
                ],
              },
            ],
          },
        }, null, 2) + "\n";
        write(file, text);
        return { file, text };
      },
    },
    {
      name: "kimi config.toml: 2 distinct hooks",
      harness: "kimi",
      identical: false,
      setup: (env) => {
        const cmdA = mkScript(env, "a.mjs");
        const cmdB = mkScript(env, "b.mjs");
        const file = path.join(env.homes.kimi!, "config.toml");
        const text = [
          `[[hooks]]\nevent = "PreToolUse"\nmatcher = "Bash"\ncommand = ${JSON.stringify(cmdA)}\ntimeout = 11\n`,
          `[[hooks]]\nevent = "PreToolUse"\ncommand = ${JSON.stringify(cmdB)}\ntimeout = 22\n`,
        ].join("\n");
        write(file, text);
        return { file, text };
      },
    },
  ];
}

// Formal Rule (bounded check): across all 16 JSON/TOML layouts (2 or 3 hooks across groups, inside one group, flat+grouped,
// distinct and identical) and both freshly saved v2 keys and pre-existing v1 positional keys, every 1- and 2-switch off
// sequence, saving while a sibling is off, and switching back on (all restore orders for distinct hooks, reverse order for
// identical hooks) keeps every hook's exact saved guardrails under that hook and never shows one hook's guardrails under another.
test("bounded check: switching hooks off or on keeps every hook's saved guardrails intact and disjoint across 16 JSON/TOML layouts", (t) => {
  const layouts = buildLayouts();
  const failures: string[] = [];
  let checkedSteps = 0;

  for (const layout of layouts) {
    for (const storeMode of ["v2-fresh", "v1-legacy"] as const) {
      const env = openEnv(t, "packdeck-guardrail-bound-");
      const { file, text } = layout.setup(env);
      const stashFile = path.join(env.homes.packdeck, "disabled-hooks.json");
      const guardrailsFile = path.join(env.homes.packdeck, "hook-guardrails.json");

      const initial = env.engine.hooks({ harness: layout.harness }).filter((h) => h.kind === "command");
      assert.ok(initial.length >= 2, `${layout.name} should have at least 2 command hooks`);

      const initStore = () => {
        write(file, text);
        fs.rmSync(stashFile, { force: true });
        fs.rmSync(guardrailsFile, { force: true });
        if (storeMode === "v2-fresh") {
          for (const h of initial) {
            env.engine.saveHookGuardrail(h.id, { name: `case-${h.timeout}`, expect: "allow" });
          }
        } else {
          const cases = initial.map((h, idx) => ({
            id: `20000000-0000-4000-8000-${String(idx).padStart(12, "0")}`,
            hookId: h.id,
            hookKey: legacyV1Key(h, legacyGrokNameFor(h)),
            name: `case-${h.timeout}`,
            expect: "allow",
            dialect: layout.harness === "grok" ? "grok" : layout.harness === "codex" ? "codex" : layout.harness === "cursor" ? "cursor" : "claude",
            event: h.event,
            stdinJson: "{}",
          }));
          write(guardrailsFile, JSON.stringify({ version: 1, cases }, null, 2));
        }
      };

      const assertExpected = (label: string, expectedByTimeout: Map<number, string[]>) => {
        checkedSteps += 1;
        const now = env.engine.hooks({ harness: layout.harness }).filter((h) => h.kind === "command");
        for (const [timeout, expectedNames] of expectedByTimeout) {
          const found = now.find((h) => h.timeout === timeout);
          if (!found) {
            failures.push(`${layout.name} (${storeMode}) [${label}]: timeout=${timeout} vanished`);
            continue;
          }
          let actual: string[];
          try {
            actual = env.engine.hookGuardrails(found.id).map((c) => c.name).sort();
          } catch (err) {
            failures.push(`${layout.name} (${storeMode}) [${label}]: timeout=${timeout} threw: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
          const want = [...expectedNames].sort();
          if (JSON.stringify(actual) !== JSON.stringify(want)) {
            failures.push(`${layout.name} (${storeMode}) [${label}]: timeout=${timeout} got ${JSON.stringify(actual)}, want ${JSON.stringify(want)}`);
          }
          if (!found.stashed) {
            try {
              const preview = env.engine.previewHookGuardrails(found.id);
              const previewNames = preview.cases.map((c) => c.fixture.name).sort();
              if (JSON.stringify(previewNames) !== JSON.stringify(want)) {
                failures.push(`${layout.name} (${storeMode}) [${label}]: preview for timeout=${timeout} got ${JSON.stringify(previewNames)}, want ${JSON.stringify(want)}`);
              }
            } catch (err) {
              failures.push(`${layout.name} (${storeMode}) [${label}]: preview for timeout=${timeout} threw: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      };

      const offSeqs: number[][] = [];
      for (let i = 0; i < initial.length; i += 1) {
        offSeqs.push([i]);
        for (let j = 0; j < initial.length; j += 1) if (j !== i) offSeqs.push([i, j]);
      }

      for (const offSeq of offSeqs) {
        // Distinct hooks test BOTH reverse and same-order restores; identical hooks test reverse order
        // (non-reverse restore into a file still holding another identical hook swaps IDs due to restore order)
        // plus, for 2-hook identical layouts where switching both off empties the file, switching only the first
        // hook back on (second still stashed), where IDs remain distinct and neither hook may steal the other's guardrail.
        const restoreOrders: Array<{ name: string; order: number[]; partial?: boolean }> = offSeq.length === 2
          ? layout.identical
            ? initial.length === 2
              ? [
                  { name: "reverse", order: [...offSeq].reverse() },
                  { name: "first-back-on", order: [offSeq[0]], partial: true },
                ]
              : [{ name: "reverse", order: [...offSeq].reverse() }]
            : [
                { name: "reverse", order: [...offSeq].reverse() },
                { name: "same-order", order: [...offSeq] },
              ]
          : [{ name: "reverse", order: [...offSeq].reverse() }];

        for (const restore of restoreOrders) {
          initStore();
          const expected = new Map(initial.map((h) => [h.timeout!, [`case-${h.timeout}`]]));
          const seqTag = `off=${offSeq.map((i) => initial[i].timeout).join("->")},on=${restore.name}`;

          for (const idx of offSeq) {
            env.engine.toggleHook(initial[idx].id, false);
            assertExpected(`${seqTag} after off ${initial[idx].timeout}`, expected);
          }

          // While hooks are switched off, save a new guardrail on the first remaining live hook (if any).
          if (!restore.partial) {
            const survivor = env.engine.hooks({ harness: layout.harness }).find((h) => h.kind === "command" && !h.stashed);
            if (survivor && survivor.timeout !== undefined) {
              const extra = `added-while-off-${survivor.timeout}`;
              env.engine.saveHookGuardrail(survivor.id, { name: extra, expect: "deny" });
              expected.get(survivor.timeout)!.push(extra);
              assertExpected(`${seqTag} after save while off`, expected);
            }
          }

          for (const idx of restore.order) {
            env.engine.toggleHook(initial[idx].id, true);
            assertExpected(`${seqTag} after on ${initial[idx].timeout}`, expected);
          }
        }
      }

      // Also test multi-hook batch switches off and back on.
      // switchNamedHooks restores in reverse stash order for every layout (including identical hooks);
      // toggleHooksMany applies items in caller order, so distinct hooks also test forward (non-reverse) restore.
      initStore();
      const expectedNamed = new Map(initial.map((h) => [h.timeout!, [`case-${h.timeout}`]]));
      env.engine.switchNamedHooks(initial.map((h) => h.id), false);
      assertExpected("switchNamedHooks-off", expectedNamed);
      env.engine.switchNamedHooks(initial.map((h) => h.id), true);
      assertExpected("switchNamedHooks-on", expectedNamed);

      initStore();
      const expectedMany = new Map(initial.map((h) => [h.timeout!, [`case-${h.timeout}`]]));
      env.engine.toggleHooksMany(initial.map((h) => ({ id: h.id, enabled: false })));
      assertExpected("toggleHooksMany-off", expectedMany);
      const restoreMany = layout.identical ? [...initial].reverse() : initial;
      env.engine.toggleHooksMany(restoreMany.map((h) => ({ id: h.id, enabled: true })));
      assertExpected("toggleHooksMany-on", expectedMany);
    }
  }

  assert.ok(checkedSteps > 500, `expected broad bounded coverage, checked ${checkedSteps} steps`);
  assert.deepEqual(failures, []);
});

test("verifyHookGuardrails runs and passes on a shifted Grok hook after switching off an earlier group and after restoring it", async (t) => {
  const { root, homes, engine } = openEnv(t);
  const marker = path.join(root, "runs.txt");
  const scriptA = path.join(homes.grok, "bash.mjs");
  const scriptB = path.join(homes.grok, "unfiltered.mjs");
  write(scriptA, guardScript(marker, "bash", "rm -rf /"));
  write(scriptB, guardScript(marker, "unfiltered", "git push --force"));
  const cmdA = `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptA)}`;
  const cmdB = `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptB)}`;
  write(path.join(homes.grok, "config.toml"), [
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmdA)}\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmdB)}\n`,
  ].join("\n"));

  const hooks = engine.hooks({ harness: "grok" });
  const bashHook = hooks.find((h) => h.matcher === "Bash")!;
  const unfilteredHook = hooks.find((h) => h.matcher === "")!;

  engine.saveHookGuardrail(bashHook.id, { name: "Block rm", expect: "deny", stdinJson: JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /" } }) });
  const savedUnfiltered = engine.saveHookGuardrail(unfilteredHook.id, { name: "Block force push", expect: "deny", stdinJson: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push --force" } }) });

  engine.toggleHook(bashHook.id, false);
  assert.deepEqual(engine.hookGuardrails(unfilteredHook.id).map((c) => c.id), [savedUnfiltered.id]);
  assert.deepEqual(engine.hookGuardrails(bashHook.id).map((c) => c.name), ["Block rm"]);

  const previewWhileOff = previewHookGuardrails(homes, homes.packdeck, unfilteredHook.id);
  const resWhileOff = await verifyHookGuardrails(homes, homes.packdeck, unfilteredHook.id, previewWhileOff.previewHash);
  assert.deepEqual(resWhileOff.map((r) => [r.name, r.passed, r.actual]), [["Block force push", true, "deny"]]);
  assert.equal(fs.readFileSync(marker, "utf8").trim(), "unfiltered:git push --force");

  engine.toggleHook(bashHook.id, true);
  assert.deepEqual(engine.hookGuardrails(unfilteredHook.id).map((c) => c.id), [savedUnfiltered.id]);
  assert.deepEqual(engine.hookGuardrails(bashHook.id).map((c) => c.name), ["Block rm"]);
  engine.removeHookGuardrail(unfilteredHook.id, savedUnfiltered.id);
  assert.deepEqual(engine.hookGuardrails(unfilteredHook.id), []);
  assert.deepEqual(engine.hookGuardrails(bashHook.id).map((c) => c.name), ["Block rm"]);
});

test("pre-existing Grok positional hookId guardrails stay attached across group shifts and non-reverse restores", (t) => {
  const { homes, engine } = openEnv(t);
  const scriptA = path.join(homes.grok, "a.mjs");
  const scriptB = path.join(homes.grok, "b.mjs");
  const scriptC = path.join(homes.grok, "c.mjs");
  for (const file of [scriptA, scriptB, scriptC]) write(file, "process.exit(0);\n");
  const cmd = (file: string) => `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`;
  write(path.join(homes.grok, "config.toml"), [
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd(scriptA))}\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Read"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd(scriptB))}\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd(scriptC))}\n`,
  ].join("\n"));

  const [hookA, hookB, hookC] = engine.hooks({ harness: "grok" });
  write(path.join(homes.packdeck, "hook-guardrails.json"), JSON.stringify({
    version: 1,
    cases: [
      { id: "30000000-0000-4000-8000-000000000001", hookId: "grok:config.toml:PreToolUse[0].hooks[0]", hookKey: legacyV1Key(hookA, legacyGrokNameFor(hookA)), name: "old-a", expect: "allow", dialect: "grok", event: "PreToolUse", stdinJson: "{}" },
      { id: "30000000-0000-4000-8000-000000000002", hookId: "grok:config.toml:PreToolUse[1].hooks[0]", hookKey: legacyV1Key(hookB, legacyGrokNameFor(hookB)), name: "old-b", expect: "allow", dialect: "grok", event: "PreToolUse", stdinJson: "{}" },
      { id: "30000000-0000-4000-8000-000000000003", hookId: "grok:config.toml:PreToolUse[2].hooks[0]", hookKey: legacyV1Key(hookC, legacyGrokNameFor(hookC)), name: "old-c", expect: "allow", dialect: "grok", event: "PreToolUse", stdinJson: "{}" },
    ],
  }, null, 2));

  engine.toggleHook(hookA.id, false);
  assert.deepEqual(engine.hookGuardrails(hookA.id).map((c) => c.name), ["old-a"]);
  assert.deepEqual(engine.hookGuardrails(hookB.id).map((c) => c.name), ["old-b"]);
  assert.deepEqual(engine.hookGuardrails(hookC.id).map((c) => c.name), ["old-c"]);

  engine.toggleHook(hookB.id, false);
  engine.toggleHook(hookA.id, true); // non-reverse restore
  assert.deepEqual(engine.hookGuardrails(hookA.id).map((c) => c.name), ["old-a"]);
  assert.deepEqual(engine.hookGuardrails(hookB.id).map((c) => c.name), ["old-b"]);
  assert.deepEqual(engine.hookGuardrails(hookC.id).map((c) => c.name), ["old-c"]);
});

test("pre-existing v1 positional guardrails survive both a script edit and switching off an earlier hook", (t) => {
  const { homes, engine } = openEnv(t);
  const scriptA = path.join(homes.claude, "hooks", "a.mjs");
  const scriptB = path.join(homes.claude, "hooks", "b.mjs");
  write(scriptA, "process.exit(0);\n");
  write(scriptB, "process.exit(0);\n");
  const cmd = (file: string) => `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`;
  write(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: cmd(scriptA) }] },
        { matcher: "", hooks: [{ type: "command", command: cmd(scriptB) }] },
      ],
    },
  }));

  const [hookA, hookB] = engine.hooks({ harness: "claude" });
  write(path.join(homes.packdeck, "hook-guardrails.json"), JSON.stringify({
    version: 1,
    cases: [
      { id: "40000000-0000-4000-8000-000000000001", hookId: hookA.id, hookKey: legacyV1Key(hookA), name: "v1-a", expect: "allow", dialect: "claude", event: "PreToolUse", stdinJson: "{}" },
      { id: "40000000-0000-4000-8000-000000000002", hookId: hookB.id, hookKey: legacyV1Key(hookB), name: "v1-b", expect: "deny", dialect: "claude", event: "PreToolUse", stdinJson: "{}" },
    ],
  }, null, 2));

  // Edit script B (changing hook B's ID so hookId no longer matches) AND switch off hook A (shifting hook B to gi=0).
  write(scriptB, "process.exit(0);\n// edited after v1 save\n");
  engine.toggleHook(hookA.id, false);
  const editedB = engine.hooks({ harness: "claude" }).find((h) => !h.stashed)!;
  assert.notEqual(editedB.id, hookB.id);
  assert.deepEqual(engine.hookGuardrails(editedB.id).map((c) => c.name), ["v1-b"]);
  assert.deepEqual(engine.hookGuardrails(hookA.id).map((c) => c.name), ["v1-a"]);
});

test("standalone script quarantine, Antigravity named groups, shell variants, and symlinked agent homes preserve guardrail isolation", (t) => {
  // 1. Standalone script quarantine
  {
    const { homes, engine } = openEnv(t);
    const scriptA = path.join(homes.grok, "hooks", "a.sh");
    const scriptB = path.join(homes.grok, "hooks", "b.sh");
    write(scriptA, "#!/bin/sh\nexit 0\n", 0o755);
    write(scriptB, "#!/bin/sh\nexit 0\n", 0o755);
    const hooks = engine.hooks({ harness: "grok" });
    const hookA = hooks.find((h) => h.sourceFile === scriptA)!;
    const hookB = hooks.find((h) => h.sourceFile === scriptB)!;
    engine.saveHookGuardrail(hookA.id, { name: "stand-a", expect: "allow" });
    engine.saveHookGuardrail(hookB.id, { name: "stand-b", expect: "deny" });
    engine.toggleHook(hookA.id, false);
    assert.deepEqual(engine.hookGuardrails(hookA.id).map((c) => c.name), ["stand-a"]);
    assert.deepEqual(engine.hookGuardrails(hookB.id).map((c) => c.name), ["stand-b"]);
    engine.toggleHook(hookA.id, true);
    assert.deepEqual(engine.hookGuardrails(hookA.id).map((c) => c.name), ["stand-a"]);
    assert.deepEqual(engine.hookGuardrails(hookB.id).map((c) => c.name), ["stand-b"]);
  }

  // 2. Antigravity named groups switching off/on
  {
    const { homes, engine } = openEnv(t);
    const script = path.join(homes.gemini, "guard.mjs");
    write(script, "process.exit(0);\n");
    const hook = { matcher: "run_shell_command", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}` }] };
    write(path.join(homes.gemini, "hooks.json"), JSON.stringify({ lint: { BeforeTool: [hook] }, audit: { BeforeTool: [hook] } }));
    const hooks = engine.hooks({ harness: "antigravity" });
    const lint = hooks.find((h) => h.groupName === "lint")!;
    const audit = hooks.find((h) => h.groupName === "audit")!;
    engine.saveHookGuardrail(lint.id, { name: "lint-case", expect: "allow" });
    engine.saveHookGuardrail(audit.id, { name: "audit-case", expect: "deny" });
    engine.toggleHook(lint.id, false);
    assert.deepEqual(engine.hookGuardrails(lint.id).map((c) => c.name), ["lint-case"]);
    assert.deepEqual(engine.hookGuardrails(audit.id).map((c) => c.name), ["audit-case"]);
    engine.toggleHook(lint.id, true);
    assert.deepEqual(engine.hookGuardrails(lint.id).map((c) => c.name), ["lint-case"]);
    assert.deepEqual(engine.hookGuardrails(audit.id).map((c) => c.name), ["audit-case"]);
  }

  // 3. Claude hooks differing only by shell
  {
    const { homes, engine } = openEnv(t);
    const script = path.join(homes.claude, "hooks", "check.mjs");
    write(script, "process.exit(0);\n");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    write(path.join(homes.claude, "settings.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: cmd, shell: "bash", timeout: 11 }] },
          { matcher: "Bash", hooks: [{ type: "command", command: cmd, shell: "powershell", timeout: 22 }] },
        ],
      },
    }));
    const hooks = engine.hooks({ harness: "claude" });
    const bashShell = hooks.find((h) => h.shell === "bash")!;
    const psShell = hooks.find((h) => h.shell === "powershell")!;
    engine.saveHookGuardrail(bashShell.id, { name: "bash-shell-case", expect: "allow" });
    engine.saveHookGuardrail(psShell.id, { name: "ps-shell-case", expect: "deny" });
    engine.toggleHook(bashShell.id, false);
    assert.deepEqual(engine.hookGuardrails(bashShell.id).map((c) => c.name), ["bash-shell-case"]);
    assert.deepEqual(engine.hookGuardrails(psShell.id).map((c) => c.name), ["ps-shell-case"]);
    engine.toggleHook(bashShell.id, true);
    // Changing a hook's configured shell changes its declaration, so it does not inherit the old shell's guardrails.
    write(path.join(homes.claude, "settings.json"), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: cmd, shell: "zsh", timeout: 11 }] }] },
    }));
    const [zshShell] = engine.hooks({ harness: "claude" });
    assert.deepEqual(engine.hookGuardrails(zshShell.id), []);
  }

  // 3b. Editing the shared script while the earlier of two identical hooks is stashed never leaks the stashed hook's guardrails onto the live sibling.
  {
    const { homes, engine } = openEnv(t);
    const script = path.join(homes.claude, "hooks", "dup.mjs");
    write(script, "process.exit(0);\n");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    write(path.join(homes.claude, "settings.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
          { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
        ],
      },
    }));
    const [hook0, hook1] = engine.hooks({ harness: "claude" });
    engine.saveHookGuardrail(hook0.id, { name: "dup-zero", expect: "allow" });
    engine.saveHookGuardrail(hook1.id, { name: "dup-one", expect: "deny" });
    engine.toggleHook(hook0.id, false);
    write(script, "process.exit(0);\n// edited while hook0 is stashed\n");
    const liveAfterEdit = engine.hooks({ harness: "claude" }).find((h) => !h.stashed)!;
    assert.deepEqual(engine.hookGuardrails(hook0.id).map((c) => c.name), ["dup-zero"]);
    assert.deepEqual(engine.hookGuardrails(liveAfterEdit.id), []);
    assert.throws(() => engine.saveHookGuardrail(liveAfterEdit.id, { name: "new", expect: "allow" }), /More than one hook shares this declaration key/);
  }

  // 3c. Editing the shared script while the later of two identical hooks is stashed keeps both hooks' occurrence slots distinct and writable.
  {
    const { homes, engine } = openEnv(t);
    const script = path.join(homes.claude, "hooks", "dup-later.mjs");
    write(script, "process.exit(0);\n");
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    write(path.join(homes.claude, "settings.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
          { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
        ],
      },
    }));
    const [hook0, hook1] = engine.hooks({ harness: "claude" });
    engine.saveHookGuardrail(hook0.id, { name: "later-zero", expect: "allow" });
    engine.saveHookGuardrail(hook1.id, { name: "later-one", expect: "deny" });
    engine.toggleHook(hook1.id, false);
    write(script, "process.exit(0);\n// edited while hook1 is stashed\n");
    const liveAfterEdit = engine.hooks({ harness: "claude" }).find((h) => !h.stashed)!;
    assert.deepEqual(engine.hookGuardrails(liveAfterEdit.id).map((c) => c.name), ["later-zero"]);
    assert.deepEqual(engine.hookGuardrails(hook1.id).map((c) => c.name), ["later-one"]);
    engine.saveHookGuardrail(liveAfterEdit.id, { name: "later-zero-extra", expect: "deny" });
    engine.saveHookGuardrail(hook1.id, { name: "later-one-extra", expect: "allow" });
    assert.deepEqual(engine.hookGuardrails(liveAfterEdit.id).map((c) => c.name).sort(), ["later-zero", "later-zero-extra"]);
    assert.deepEqual(engine.hookGuardrails(hook1.id).map((c) => c.name).sort(), ["later-one", "later-one-extra"]);
  }

  // 3d. When another command sharing the same script hash is also stashed alongside an alike copy and the script is edited,
  // copies stay treated as unclear so the live copy never jumps ahead of the stashed copy's slot.
  {
    const { homes, engine } = openEnv(t);
    const script = path.join(homes.claude, "hooks", "shared-hash.mjs");
    write(script, "process.exit(0);\n");
    const plainCmd = `${process.execPath} ${script}`;
    const quotedCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
    write(path.join(homes.claude, "settings.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: quotedCmd, timeout: 11 }] },
          { matcher: "Bash", hooks: [{ type: "command", command: plainCmd, timeout: 22 }] },
          { matcher: "Bash", hooks: [{ type: "command", command: plainCmd, timeout: 33 }] },
        ],
      },
    }));
    const [quotedHook, plain0, plain1] = engine.hooks({ harness: "claude" });
    engine.saveHookGuardrail(plain0.id, { name: "plain-zero", expect: "allow" });
    engine.saveHookGuardrail(plain1.id, { name: "plain-one", expect: "deny" });
    engine.toggleHook(quotedHook.id, false);
    engine.toggleHook(plain0.id, false);
    write(script, "process.exit(0);\n// edited while quoted and plain0 are stashed\n");
    const livePlain1 = engine.hooks({ harness: "claude" }).find((h) => !h.stashed)!;
    assert.deepEqual(engine.hookGuardrails(plain0.id).map((c) => c.name), ["plain-zero"]);
    assert.deepEqual(engine.hookGuardrails(livePlain1.id), []);
    assert.throws(() => engine.saveHookGuardrail(livePlain1.id, { name: "new", expect: "allow" }), /More than one hook shares this declaration key/);
  }

  // 4. Symlinked agent home directory (settingsPlace resolves parent dir on stash)
  if (process.platform !== "win32") {
    const root = plainFolder("packdeck-guardrail-link-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const realHome = path.join(root, "real-home");
    const linkHome = path.join(root, "link-home");
    fs.mkdirSync(realHome, { recursive: true });
    fs.symlinkSync(realHome, linkHome);
    const homes = { ...defaultHomes(linkHome), grokSystem: path.join(root, "etc-grok") };
    fs.mkdirSync(homes.packdeck, { recursive: true });
    fs.mkdirSync(homes.claude, { recursive: true });
    const scriptA = path.join(homes.claude, "hooks", "a.mjs");
    const scriptB = path.join(homes.claude, "hooks", "b.mjs");
    write(scriptA, "process.exit(0);\n");
    write(scriptB, "process.exit(0);\n");
    write(path.join(homes.claude, "settings.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptA)}` }] },
          { matcher: "", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptB)}` }] },
        ],
      },
    }));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
    const [hookA, hookB] = engine.hooks({ harness: "claude" });
    engine.saveHookGuardrail(hookA.id, { name: "link-a", expect: "allow" });
    engine.saveHookGuardrail(hookB.id, { name: "link-b", expect: "deny" });
    engine.toggleHook(hookA.id, false);
    assert.deepEqual(engine.hookGuardrails(hookA.id).map((c) => c.name), ["link-a"]);
    assert.deepEqual(engine.hookGuardrails(hookB.id).map((c) => c.name), ["link-b"]);
    engine.toggleHook(hookA.id, true);
    assert.deepEqual(engine.hookGuardrails(hookA.id).map((c) => c.name), ["link-a"]);
    assert.deepEqual(engine.hookGuardrails(hookB.id).map((c) => c.name), ["link-b"]);
  }
});

test("pre-existing v1 guardrails on two alike hooks stay isolated when both go off and the first comes back on", (t) => {
  const { homes, engine } = openEnv(t);
  const script = path.join(homes.claude, "hooks", "v1-alike.mjs");
  write(script, "process.exit(0);\n");
  const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  write(path.join(homes.claude, "settings.json"), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 11 }] },
        { matcher: "Bash", hooks: [{ type: "command", command: cmd, timeout: 22 }] },
      ],
    },
  }));
  const [hook0, hook1] = engine.hooks({ harness: "claude" });
  write(path.join(homes.packdeck, "hook-guardrails.json"), JSON.stringify({
    version: 1,
    cases: [
      { id: "50000000-0000-4000-8000-000000000001", hookId: hook0.id, hookKey: legacyV1Key(hook0), name: "v1-alike-0", expect: "allow", dialect: "claude", event: "PreToolUse", stdinJson: "{}" },
      { id: "50000000-0000-4000-8000-000000000002", hookId: hook1.id, hookKey: legacyV1Key(hook1), name: "v1-alike-1", expect: "deny", dialect: "claude", event: "PreToolUse", stdinJson: "{}" },
    ],
  }, null, 2));
  engine.toggleHook(hook0.id, false);
  engine.toggleHook(hook1.id, false);
  engine.toggleHook(hook0.id, true);
  assert.deepEqual(engine.hookGuardrails(hook0.id).map((c) => c.name), ["v1-alike-0"]);
  assert.deepEqual(engine.hookGuardrails(hook1.id).map((c) => c.name), ["v1-alike-1"]);
});
