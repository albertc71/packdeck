import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { canonicalHookIdentity, needsShellExecution } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";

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
// while keeping direct execution, ASCII space/tab separators, Windows handling, and installed hook identity.
test("POSIX Test Hook keeps unquoted non-breaking spaces inside one argument at preview and runner boundaries", async (t) => {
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

  const recorderBytes = fs.readFileSync(recorder);
  const expectedIdentity = canonicalHookIdentity(
    "PreToolUse",
    "Bash",
    "command",
    command,
    null,
    recorderBytes,
    "report summary --dry-run",
  );
  assert.equal(hook.sha256, expectedIdentity.sha256, "installed hook identity must stay unchanged");

  const preview = engine.previewHookTest(hook.id);
  assert.equal(preview.runnable, true);
  assert.equal(preview.useShell, false);
  assert.deepEqual(preview.argv, [process.execPath, recorder, label, "--dry-run"]);
  const displayToken = (token: string) => (/[\s"'\\$`|&;<>()[\]*?]/.test(token) ? JSON.stringify(token) : token);
  assert.equal(preview.resolvedCommand, `${displayToken(process.execPath)} ${displayToken(recorder)} "${label}" --dry-run`);

  const result = await engine.runHookTest(hook.id, { confirmed: true, previewHash: preview.previewHash });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), [label, "--dry-run"]);

  const shellArgv = JSON.parse(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" }));
  assert.deepEqual(JSON.parse(result.stdout), shellArgv);

  const edgeCases: Array<{ command: string; expected: string[] }> = [
    { command: `"${process.execPath}" "${recorder}" \u00a0`, expected: ["\u00a0"] },
    { command: `"${process.execPath}" "${recorder}" \u00a0lead trail\u00a0`, expected: ["\u00a0lead", "trail\u00a0"] },
    { command: `"${process.execPath}" "${recorder}" "a b"\u00a0'c d' --flag`, expected: ["a b\u00a0c d", "--flag"] },
    { command: `"${process.execPath}" "${recorder}" report\u00a0#tag`, expected: ["report\u00a0#tag"] },
  ];

  for (const item of edgeCases) {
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

  const nbspScript = path.join(root, "my\u00a0hook.mjs");
  fs.writeFileSync(nbspScript, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  const scriptCmd = `"${process.execPath}" ${nbspScript} --ok`;
  writeClaudeCommandHook(homes, scriptCmd);
  const [scriptHook] = engine.hooks({ harness: "claude" });
  const scriptPreview = engine.previewHookTest(scriptHook.id);
  assert.equal(scriptPreview.useShell, false);
  assert.deepEqual(scriptPreview.argv, [process.execPath, nbspScript, "--ok"]);
  assert.equal(scriptPreview.scriptPath, nbspScript);
  assert.match(scriptPreview.scriptSha256 ?? "", /^[0-9a-f]{64}$/);
  const scriptResult = await engine.runHookTest(scriptHook.id, { confirmed: true, previewHash: scriptPreview.previewHash });
  assert.equal(scriptResult.exitCode, 0);
  assert.deepEqual(JSON.parse(scriptResult.stdout), ["--ok"]);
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

// Regression intent: POSIX word-boundary checks treat only space and tab as blanks, leaving win32 unchanged.
test("needsShellExecution treats U+00A0 as non-blank on POSIX and keeps Windows rules unchanged", () => {
  assert.equal(needsShellExecution("node /tmp/hook.mjs report\u00a0#tag", "linux"), false);
  assert.equal(needsShellExecution("node /tmp/hook.mjs report #comment", "linux"), true);
  assert.equal(needsShellExecution("node /tmp/hook.mjs report\t#comment", "linux"), true);
  assert.equal(needsShellExecution("#comment", "linux"), true);
  assert.equal(needsShellExecution("if\u00a0true", "linux"), false);
  assert.equal(needsShellExecution("if true", "linux"), true);
  assert.equal(needsShellExecution("FOO=bar\u00a0baz node /tmp/hook.mjs", "linux"), true);

  assert.equal(needsShellExecution("node C:\\hook.mjs report\u00a0#tag", "win32"), true);
  assert.equal(needsShellExecution('node "C:\\Program Files\\hook.mjs" --dry-run', "win32"), false);
});
