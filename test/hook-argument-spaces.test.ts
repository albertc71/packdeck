import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { needsShellExecution } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";

// Pinned baseline canonicalHookIdentity("PreToolUse", "Bash", "command", ..., recorderBytes, "report summary --dry-run").
const PINNED_REPORT_SUMMARY_SHA256 = "017e8a230f76e8b2915aa0f222a9e2b1bfa1e922760d99f72653a2a184afc733";

function makeScratchHomes(t: test.TestContext): { root: string; homes: Homes } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-hook-nbsp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = defaultHomes(root);
  const grokSystem = path.join(root, "grok-system");
  const homes: Homes = { ...base, grokSystem };
  for (const dir of [
    homes.packdeck,
    homes.claude,
    homes.codex,
    homes.gemini,
    homes.grok,
    grokSystem,
    homes.pi!,
    homes.copilot!,
    homes.kimi!,
    homes.kimiCode!,
    homes.opencode!,
    homes.cursor!,
    homes.agents!,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return { root, homes };
}

function openHookEngine(homes: Homes) {
  return openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
    registerWithCli: false,
  });
}

function writeClaudeCommandHook(homes: Homes, command: string): void {
  fs.writeFileSync(
    path.join(homes.claude, "settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }],
      },
    }),
  );
}

// Regression intent: preserve a pasted U+00A0 inside an unquoted POSIX Test Hook argument
// while keeping direct execution, Hook Source parity, and installed hook identity.
test("POSIX Test Hook keeps unquoted non-breaking spaces inside one argument at preview, runner, and read boundaries", async (t) => {
  if (process.platform === "win32") {
    t.skip("needs macOS or Linux");
    return;
  }

  const { root, homes } = makeScratchHomes(t);
  const recorder = path.join(root, "record-args.mjs");
  fs.writeFileSync(recorder, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");

  const label = "report\u00a0summary";
  const command = `"${process.execPath}" "${recorder}" ${label} --dry-run`;
  writeClaudeCommandHook(homes, command);

  const engine = openHookEngine(homes);
  const [hook] = engine.hooks({ harness: "claude" });
  assert.ok(hook);
  assert.equal(hook.sha256, PINNED_REPORT_SUMMARY_SHA256, "installed hook identity must stay unchanged");

  const preview = engine.previewHookTest(hook.id);
  assert.equal(preview.runnable, true);
  assert.equal(preview.useShell, false);
  assert.deepEqual(preview.argv, [process.execPath, recorder, label, "--dry-run"]);
  assert.ok(
    preview.resolvedCommand?.endsWith(` "${label}" --dry-run`),
    `expected resolvedCommand to quote ${JSON.stringify(label)} before --dry-run, got ${JSON.stringify(preview.resolvedCommand)}`,
  );

  const result = await engine.runHookTest(hook.id, { confirmed: true, previewHash: preview.previewHash });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), [label, "--dry-run"]);

  const shellArgv = JSON.parse(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" }));
  assert.deepEqual(JSON.parse(result.stdout), shellArgv);

  const directEdgeCases: Array<{ command: string; expected: string[] }> = [
    { command: `"${process.execPath}" "${recorder}" \u00a0`, expected: ["\u00a0"] },
    { command: `"${process.execPath}" "${recorder}" \u00a0lead trail\u00a0`, expected: ["\u00a0lead", "trail\u00a0"] },
    { command: `"${process.execPath}" "${recorder}" "a b"\u00a0'c d' --flag`, expected: ["a b\u00a0c d", "--flag"] },
  ];

  for (const item of directEdgeCases) {
    writeClaudeCommandHook(homes, item.command);
    const [edgeHook] = engine.hooks({ harness: "claude" });
    assert.ok(edgeHook);
    const edgePreview = engine.previewHookTest(edgeHook.id);
    assert.equal(edgePreview.useShell, false, `expected direct argv for ${JSON.stringify(item.command)}`);
    assert.deepEqual(edgePreview.argv, [process.execPath, recorder, ...item.expected]);
    const edgeResult = await engine.runHookTest(edgeHook.id, { confirmed: true, previewHash: edgePreview.previewHash });
    assert.equal(edgeResult.exitCode, 0);
    assert.deepEqual(JSON.parse(edgeResult.stdout), item.expected);
    const edgeShell = JSON.parse(execFileSync("/bin/sh", ["-c", item.command], { encoding: "utf8" }));
    assert.deepEqual(JSON.parse(edgeResult.stdout), edgeShell);
  }

  // Keep conservative shell routing when NBSP immediately precedes # so single-quoted literals are not expanded.
  const hashCommand = `"${process.execPath}" "${recorder}" '$PLUGIN_ROOT' report\u00a0#tag`;
  writeClaudeCommandHook(homes, hashCommand);
  const [hashHook] = engine.hooks({ harness: "claude" });
  const hashOpts = { extraEnv: { PLUGIN_ROOT: "/tmp/should-not-expand" } };
  const hashPreview = engine.previewHookTest(hashHook.id, hashOpts);
  assert.equal(hashPreview.useShell, true);
  const hashResult = await engine.runHookTest(hashHook.id, { ...hashOpts, confirmed: true, previewHash: hashPreview.previewHash });
  assert.equal(hashResult.exitCode, 0);
  assert.deepEqual(JSON.parse(hashResult.stdout), ["$PLUGIN_ROOT", "report\u00a0#tag"]);

  // Quote the scratch-directory prefix so spaces in TMPDIR do not split while leaving the NBSP filename unquoted.
  const hooksDir = path.join(homes.claude, "hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(hooksDir, "my"), "// decoy file that legacy whitespace splitting would match\n");
  const nbspScript = path.join(hooksDir, "my\u00a0hook.mjs");
  const nbspScriptSource = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";
  fs.writeFileSync(nbspScript, nbspScriptSource);
  const scriptCmd = `"${process.execPath}" "${hooksDir}/"my\u00a0hook.mjs --ok`;
  writeClaudeCommandHook(homes, scriptCmd);
  const [scriptHook] = engine.hooks({ harness: "claude" });
  const scriptPreview = engine.previewHookTest(scriptHook.id);
  assert.equal(scriptPreview.useShell, false);
  assert.deepEqual(scriptPreview.argv, [process.execPath, nbspScript, "--ok"]);
  assert.equal(scriptPreview.scriptPath, nbspScript);
  assert.match(scriptPreview.scriptSha256 ?? "", /^[0-9a-f]{64}$/);
  const scriptRead = engine.readHook(scriptHook.id);
  assert.equal(scriptRead.scriptPath, fs.realpathSync(nbspScript));
  assert.equal(scriptRead.scriptContent, nbspScriptSource);
  const scriptResult = await engine.runHookTest(scriptHook.id, { confirmed: true, previewHash: scriptPreview.previewHash });
  assert.equal(scriptResult.exitCode, 0);
  assert.deepEqual(JSON.parse(scriptResult.stdout), ["--ok"]);

  // A symlinked hook config with a relative NBSP script must resolve beside the configured path in both Test Hook and readHook.
  const realConfigDir = path.join(homes.claude, "real-config");
  fs.mkdirSync(realConfigDir, { recursive: true });
  const targetDecoy = path.join(realConfigDir, "rel\u00a0hook.mjs");
  fs.writeFileSync(targetDecoy, "process.stdout.write(JSON.stringify(['wrong-target-dir']));\n");
  const configuredScript = path.join(homes.claude, "rel\u00a0hook.mjs");
  const configuredSource = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";
  fs.writeFileSync(configuredScript, configuredSource);
  const realSettings = path.join(realConfigDir, "settings.json");
  fs.writeFileSync(
    realSettings,
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${process.execPath}" ./rel\u00a0hook.mjs --sym` }] }],
      },
    }),
  );
  const claudeSettings = path.join(homes.claude, "settings.json");
  fs.rmSync(claudeSettings, { force: true });
  fs.symlinkSync(realSettings, claudeSettings);

  const [symHook] = engine.hooks({ harness: "claude" });
  assert.ok(symHook);
  const symPreview = engine.previewHookTest(symHook.id);
  assert.equal(symPreview.useShell, false);
  assert.equal(symPreview.scriptPath, configuredScript);
  const symRead = engine.readHook(symHook.id);
  assert.equal(symRead.scriptPath, fs.realpathSync(configuredScript));
  assert.equal(symRead.scriptContent, configuredSource);
  const symResult = await engine.runHookTest(symHook.id, { confirmed: true, previewHash: symPreview.previewHash });
  assert.equal(symResult.exitCode, 0);
  assert.deepEqual(JSON.parse(symResult.stdout), ["--sym"]);

  // readHook keeps plugin-root substitution limited to explicit hook.pluginRoot so an inferred root does not expand a literal shell reference.
  fs.writeFileSync(
    realSettings,
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${process.execPath}" '\${PLUGIN_ROOT}/rel\u00a0hook.mjs' && true` }] }],
      },
    }),
  );
  const [inferredHook] = engine.hooks({ harness: "claude" });
  assert.ok(inferredHook);
  assert.equal(engine.readHook(inferredHook.id).scriptPath, undefined);
});

// Formal verification (Bounded check):
// On POSIX, for every combination of space, tab, and U+00A0 across two unquoted argument joins (9 cases),
// Test Hook keeps direct argv, preserves U+00A0 within its argument, splits only on space and tab, and
// delivers the exact argument vector /bin/sh delivers.
test("formal bounded check: all 9 space, tab, and U+00A0 combinations across two POSIX unquoted joins", async (t) => {
  if (process.platform === "win32") {
    t.skip("needs macOS or Linux");
    return;
  }

  const { root, homes } = makeScratchHomes(t);
  const recorder = path.join(root, "record-args.mjs");
  fs.writeFileSync(recorder, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  const engine = openHookEngine(homes);

  const separators = [" ", "\t", "\u00a0"] as const;
  const parts = ["alpha", "beta", "gamma"] as const;
  let checked = 0;

  for (const first of separators) {
    for (const second of separators) {
      // Expected vector derived directly from the POSIX blank rule (space and tab split; U+00A0 joins).
      const expected: string[] = [parts[0]];
      if (first === "\u00a0") expected[expected.length - 1] += first + parts[1];
      else expected.push(parts[1]);
      if (second === "\u00a0") expected[expected.length - 1] += second + parts[2];
      else expected.push(parts[2]);

      const command = `"${process.execPath}" "${recorder}" ${parts[0]}${first}${parts[1]}${second}${parts[2]}`;
      writeClaudeCommandHook(homes, command);
      const [hook] = engine.hooks({ harness: "claude" });
      assert.ok(hook);

      const preview = engine.previewHookTest(hook.id);
      assert.equal(preview.runnable, true);
      assert.equal(preview.useShell, false);
      assert.deepEqual(preview.argv, [process.execPath, recorder, ...expected]);

      const result = await engine.runHookTest(hook.id, { confirmed: true, previewHash: preview.previewHash });
      assert.equal(result.exitCode, 0);
      const actual = JSON.parse(result.stdout);
      assert.deepEqual(actual, expected);

      const shellArgv = JSON.parse(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" }));
      assert.deepEqual(actual, shellArgv);
      checked += 1;
    }
  }

  assert.equal(checked, 9);
});

test("needsShellExecution uses POSIX blanks for keywords and retains conservative # and Windows rules", () => {
  assert.equal(needsShellExecution("node /tmp/hook.mjs report\u00a0#tag", "linux"), true);
  assert.equal(needsShellExecution("node /tmp/hook.mjs report #comment", "linux"), true);
  assert.equal(needsShellExecution("node /tmp/hook.mjs report\t#comment", "linux"), true);
  assert.equal(needsShellExecution("#comment", "linux"), true);
  assert.equal(needsShellExecution("if\u00a0true", "linux"), false);
  assert.equal(needsShellExecution("if true", "linux"), true);
  assert.equal(needsShellExecution("FOO=bar\u00a0baz node /tmp/hook.mjs", "linux"), true);

  assert.equal(needsShellExecution("node C:\\hook.mjs report\u00a0#tag", "win32"), true);
  assert.equal(needsShellExecution('node "C:\\Program Files\\hook.mjs" --dry-run', "win32"), false);
});
