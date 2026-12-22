import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveApprovals, type Approval } from "../src/approvals.ts";
import { launchOf } from "../src/checks.ts";
import { comparableHookIdentity, needsShellExecution } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";

// Pinned baseline canonicalHookIdentity("PreToolUse", "Bash", "command", ..., recorderBytes, "report summary --dry-run").
const PINNED_REPORT_SUMMARY_SHA256 = "017e8a230f76e8b2915aa0f222a9e2b1bfa1e922760d99f72653a2a184afc733";

// Pinned approvals captured from untouched main for the deterministic /bin/sh library pack fixture below.
const PINNED_BASELINE_LIBRARY_APPROVALS: Record<"affectedArg" | "quotedArg" | "plainArg" | "affectedScript", Approval> = {
  affectedArg: {
    id: "hook-1581e03d03f1",
    packId: "nbsp-library-pack",
    kind: "hook",
    config: "hooks/hooks.json",
    key: "PreToolUse/3a57af55d9a4bb59/0",
    hash: "ab6bde5f0477746d1794d50188b43eb080f69fe7e3bfa52db7538c08d215416f",
    command: '"${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" report\u00a0summary --dry-run',
    at: "2026-01-01T00:00:00.000Z",
  },
  quotedArg: {
    id: "hook-4ca9c93d8edf",
    packId: "nbsp-library-pack",
    kind: "hook",
    config: "hooks/hooks.json",
    key: "PreToolUse/054a21040764ec8d/0",
    hash: "77b7b567cac83806f74ff0f6bf8d4519f1b5592423f35746a8745d8dd664629d",
    command: '"${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" "report\u00a0summary" --dry-run',
    at: "2026-01-01T00:00:00.000Z",
  },
  plainArg: {
    id: "hook-f2233552e977",
    packId: "nbsp-library-pack",
    kind: "hook",
    config: "hooks/hooks.json",
    key: "PreToolUse/433d84b75e2deeb4/0",
    hash: "0f18ec9de17a0de14a8649c2dffb0d23b8090b6bcd92b09dbeb7ff438f7e657d",
    command: '"${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" --dry-run',
    at: "2026-01-01T00:00:00.000Z",
  },
  affectedScript: {
    id: "hook-9902e4465f32",
    packId: "nbsp-library-pack",
    kind: "hook",
    config: "hooks/hooks.json",
    key: "PreToolUse/f86674250fccb0e6/0",
    hash: "7b97a8a8ba8044352242763936df4d12b5aa3a0ffe252b48fc6857967e73fad7",
    command: "${CLAUDE_PLUGIN_ROOT}/scripts/my\u00a0hook.sh --ok",
    at: "2026-01-01T00:00:00.000Z",
  },
};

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

function createLibraryHookPack(
  root: string,
  name: string,
  scriptFiles: Record<string, { content: string; executable?: boolean }>,
  preToolUse: Array<{ matcher: string; command: string }>,
): string {
  const dir = path.join(root, "sources", name);
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills", "demo-skill"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name, description: "Hook pack", version: "1.0.0", author: { name: "Tester" } }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, "skills", "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo skill\n---\nBody\n",
  );
  for (const [relative, file] of Object.entries(scriptFiles)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
    if (file.executable) fs.chmodSync(target, 0o755);
  }
  fs.writeFileSync(
    path.join(dir, "hooks", "hooks.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: preToolUse.map(({ matcher, command }) => ({
            matcher,
            hooks: [{ type: "command", command }],
          })),
        },
      },
      null,
      2,
    ),
  );
  return dir;
}

function parseNulArgs(output: string): string[] {
  return output === "" ? [] : output.slice(0, -1).split("\0");
}

function runEmittedClaudeCommand(
  root: string,
  claudeCommand: string,
  scriptFiles: Record<string, { content: string; executable?: boolean }>,
): string {
  const aliasMatch = /\/parts\/([0-9a-f]+)\//.exec(claudeCommand);
  assert.ok(aliasMatch, `expected emitted Claude command to place files under parts/<alias>/, got ${JSON.stringify(claudeCommand)}`);
  const stageRoot = path.join(root, `claude-stage-${aliasMatch[1]}`);
  for (const [relative, file] of Object.entries(scriptFiles)) {
    const dest = path.join(stageRoot, "parts", aliasMatch[1], relative);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.content);
    if (file.executable) fs.chmodSync(dest, 0o755);
  }
  return execFileSync("/bin/sh", ["-c", claudeCommand], {
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: stageRoot },
    encoding: "utf8",
  });
}

function readGeneratedClaudeCommands(pluginDir: string, matcher: string): string[] {
  const hooksFile = path.join(pluginDir, "hooks", "hooks.json");
  if (!fs.existsSync(hooksFile)) return [];
  const parsed = JSON.parse(fs.readFileSync(hooksFile, "utf8")) as {
    hooks?: { PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> };
  };
  return (parsed.hooks?.PreToolUse ?? [])
    .filter((group) => group.matcher === matcher)
    .flatMap((group) => (group.hooks ?? []).map((entry) => entry.command).filter((cmd): cmd is string => typeof cmd === "string"));
}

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

test("library hooks preserve unquoted non-breaking spaces in checks, emission, Test Hook, and selective approval renewal", async (t) => {
  if (process.platform === "win32") {
    t.skip("needs macOS or Linux");
    return;
  }

  const { root, homes } = makeScratchHomes(t);
  // Directly executable /bin/sh scripts pin interpreter to /bin/sh so baseline approval hashes stay machine-independent.
  const recorderSource = "#!/bin/sh\nfor arg in \"$@\"; do printf '%s\\0' \"$arg\"; done\n";
  const decoySource = "#!/bin/sh\nprintf 'wrong-decoy\\0'\n";
  const scriptFiles: Record<string, { content: string; executable?: boolean }> = {
    "scripts/record-args.sh": { content: recorderSource, executable: true },
    "scripts/my": { content: decoySource, executable: true },
    "scripts/my\u00a0hook.sh": { content: recorderSource, executable: true },
  };
  const label = "report\u00a0summary";
  const affectedArgCommand = PINNED_BASELINE_LIBRARY_APPROVALS.affectedArg.command;
  const quotedArgCommand = PINNED_BASELINE_LIBRARY_APPROVALS.quotedArg.command;
  const plainCommand = PINNED_BASELINE_LIBRARY_APPROVALS.plainArg.command;
  const affectedScriptCommand = PINNED_BASELINE_LIBRARY_APPROVALS.affectedScript.command;
  const hashArgCommand = '"${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" report\u00a0#tag';

  const packDir = createLibraryHookPack(root, "nbsp-library-pack", scriptFiles, [
    { matcher: "Bash", command: affectedArgCommand },
    { matcher: "Edit", command: quotedArgCommand },
    { matcher: "Write", command: plainCommand },
    { matcher: "Read", command: affectedScriptCommand },
    { matcher: "Glob", command: hashArgCommand },
  ]);

  const engine = openHookEngine(homes);
  engine.add(packDir, []);

  type DescribedPart = {
    id: string;
    kind: string;
    command?: string;
    launch?: string[];
    hash?: string;
    writes?: {
      claude?: { command?: string; leftOut?: string };
      codex?: { command?: string; commandWindows?: string; leftOut?: string };
      antigravity?: { command?: string; leftOut?: string };
    };
  };

  const parts = engine.parts() as DescribedPart[];
  const partFor = (command: string) => {
    const found = parts.find((item) => item.kind === "hook" && item.command === command);
    assert.ok(found, `missing library hook part for ${JSON.stringify(command)}`);
    return found;
  };
  const hookFor = (matcher: string) => {
    const found = engine.hooks({ sourceKind: "library" }).find((item) => item.matcher === matcher);
    assert.ok(found, `missing library hook for matcher ${matcher}`);
    return found;
  };

  const affectedArgPart = partFor(affectedArgCommand);
  const affectedArgHook = hookFor("Bash");
  assert.deepEqual(affectedArgPart.launch, ["${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh", label, "--dry-run"]);
  const claudeArgCommand = affectedArgPart.writes?.claude?.command;
  assert.ok(claudeArgCommand?.includes(`'${label}' --dry-run`), `expected Claude command to single-quote ${JSON.stringify(label)}, got ${JSON.stringify(claudeArgCommand)}`);
  assert.ok(affectedArgPart.writes?.codex?.command?.includes(`'${label}' --dry-run`));
  assert.ok(affectedArgPart.writes?.codex?.commandWindows?.includes(`'${label}' '--dry-run'`));
  assert.match(affectedArgPart.writes?.antigravity?.leftOut ?? "", /need quoting/i);
  assert.deepEqual(parseNulArgs(runEmittedClaudeCommand(root, claudeArgCommand!, scriptFiles)), [label, "--dry-run"]);

  const argPreview = engine.previewHookTest(affectedArgHook.id);
  assert.equal(argPreview.runnable, true);
  assert.equal(argPreview.useShell, false);
  assert.deepEqual(argPreview.argv?.slice(1), [label, "--dry-run"]);
  assert.ok(argPreview.resolvedCommand?.endsWith(` "${label}" --dry-run`));
  const argResult = await engine.runHookTest(affectedArgHook.id, { confirmed: true, previewHash: argPreview.previewHash });
  assert.equal(argResult.exitCode, 0);
  assert.deepEqual(parseNulArgs(argResult.stdout), [label, "--dry-run"]);
  const rawShellOut = execFileSync("/bin/sh", ["-c", affectedArgCommand], {
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: packDir },
    encoding: "utf8",
  });
  assert.deepEqual(parseNulArgs(argResult.stdout), parseNulArgs(rawShellOut));

  const affectedScriptPart = partFor(affectedScriptCommand);
  const affectedScriptHook = hookFor("Read");
  assert.deepEqual(affectedScriptPart.launch, ["${CLAUDE_PLUGIN_ROOT}/scripts/my\u00a0hook.sh", "--ok"]);
  const claudeScriptCommand = affectedScriptPart.writes?.claude?.command;
  assert.ok(claudeScriptCommand?.includes("/scripts/my\u00a0hook.sh' --ok"));
  assert.deepEqual(parseNulArgs(runEmittedClaudeCommand(root, claudeScriptCommand!, scriptFiles)), ["--ok"]);
  const scriptPreview = engine.previewHookTest(affectedScriptHook.id);
  assert.equal(scriptPreview.runnable, true);
  assert.equal(scriptPreview.useShell, false);
  assert.ok(scriptPreview.scriptPath?.endsWith(`${path.sep}scripts${path.sep}my\u00a0hook.sh`));
  const scriptResult = await engine.runHookTest(affectedScriptHook.id, { confirmed: true, previewHash: scriptPreview.previewHash });
  assert.equal(scriptResult.exitCode, 0);
  assert.deepEqual(parseNulArgs(scriptResult.stdout), ["--ok"]);

  const hashPart = partFor(hashArgCommand);
  const hashHook = hookFor("Glob");
  assert.deepEqual(hashPart.launch, ["${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh", "report\u00a0#tag"]);
  assert.ok(hashPart.writes?.claude?.command?.includes("'report\u00a0#tag'"));
  assert.deepEqual(parseNulArgs(runEmittedClaudeCommand(root, hashPart.writes!.claude!.command!, scriptFiles)), ["report\u00a0#tag"]);
  const hashPreview = engine.previewHookTest(hashHook.id);
  assert.equal(hashPreview.runnable, true);
  assert.equal(hashPreview.useShell, false);
  assert.deepEqual(hashPreview.argv?.slice(1), ["report\u00a0#tag"]);
  const hashResult = await engine.runHookTest(hashHook.id, { confirmed: true, previewHash: hashPreview.previewHash });
  assert.equal(hashResult.exitCode, 0);
  assert.deepEqual(parseNulArgs(hashResult.stdout), ["report\u00a0#tag"]);

  saveApprovals(homes.packdeck, Object.values(PINNED_BASELINE_LIBRARY_APPROVALS));

  assert.equal(hookFor("Edit").approvalStatus, "allowed", "already-quoted NBSP hook must retain its baseline approval");
  assert.equal(hookFor("Write").approvalStatus, "allowed", "unaffected hook must retain its baseline approval");
  assert.equal(hookFor("Bash").approvalStatus, "changed", "hook whose unquoted NBSP argument changed must require fresh approval");
  assert.equal(hookFor("Read").approvalStatus, "changed", "hook whose unquoted NBSP script path changed must require fresh approval");

  assert.throws(
    () => engine.allowPart(affectedArgPart.id, PINNED_BASELINE_LIBRARY_APPROVALS.affectedArg.hash),
    /changed since it was shown/,
  );
  assert.throws(
    () => engine.allowPart(affectedScriptPart.id, PINNED_BASELINE_LIBRARY_APPROVALS.affectedScript.hash),
    /changed since it was shown/,
  );

  engine.allowPart(affectedArgPart.id, affectedArgPart.hash!);
  engine.allowPart(affectedScriptPart.id, affectedScriptPart.hash!);
  assert.equal(hookFor("Bash").approvalStatus, "allowed");
  assert.equal(hookFor("Read").approvalStatus, "allowed");
});

test("profile emission dedupe keeps hooks whose POSIX argv differ by U+00A0 while omitting true duplicates", (t) => {
  if (process.platform === "win32") {
    t.skip("needs macOS or Linux");
    return;
  }

  const { root, homes } = makeScratchHomes(t);
  const shRecorder = "#!/bin/sh\nfor arg in \"$@\"; do printf '%s\\0' \"$arg\"; done\n";
  const jsRecorder = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";
  const envNodeRecorder = `#!/usr/bin/env node\n${jsRecorder}`;
  const scriptFiles: Record<string, { content: string; executable?: boolean }> = {
    "scripts/record-args.sh": { content: shRecorder, executable: true },
    "scripts/record-args.mjs": { content: jsRecorder },
    "scripts/record args.mjs": { content: jsRecorder },
    "scripts/env node.mjs": { content: envNodeRecorder, executable: true },
  };
  const label = "report\u00a0summary";
  const packDir = createLibraryHookPack(root, "nbsp-dedupe-pack", scriptFiles, [
    { matcher: "Bash", command: `"\${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" ${label} --dry-run` },
    { matcher: "Bash", command: '"${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" report summary --dry-run' },
    { matcher: "Bash", command: `"\${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" "${label}" --dry-run` },
    { matcher: "Edit", command: `node "\${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs" ${label} --dry-run` },
    { matcher: "Edit", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs" report summary --dry-run' },
    { matcher: "Edit", command: `node "\${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs" "${label}" --dry-run` },
    { matcher: "Write", command: '"${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" --dry-run\u00a0' },
    { matcher: "Write", command: '"${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" --dry-run' },
    { matcher: "Read", command: `"\${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" ${label} --dry-run` },
    { matcher: "Grep", command: `"\${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" ${label} --dry-run` },
    { matcher: "Grep", command: '"${CLAUDE_PLUGIN_ROOT}/scripts/record-args.sh" report summary --dry-run' },
    { matcher: "Glob", command: "echo report\u00a0#tag" },
    { matcher: "Glob", command: "echo report '#tag'" },
    { matcher: "WebFetch", command: `node "\${CLAUDE_PLUGIN_ROOT}/scripts/record args.mjs" ${label} --dry-run` },
    { matcher: "Task", command: `node "\${CLAUDE_PLUGIN_ROOT}/scripts/record args.mjs" ${label} --dry-run` },
    { matcher: "MultiEdit", command: `"\${CLAUDE_PLUGIN_ROOT}/scripts/env node.mjs" ${label} --dry-run` },
    { matcher: "MultiEdit", command: `node "\${CLAUDE_PLUGIN_ROOT}/scripts/env node.mjs" ${label} --dry-run` },
  ]);

  const engine = openHookEngine(homes);
  const pack = engine.add(packDir, []);
  for (const part of engine.parts() as Array<{ id?: string; kind?: string; hash?: string }>) {
    if (part.kind === "hook" && part.id && part.hash) engine.allowPart(part.id, part.hash);
  }
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const grokPluginDir = path.join(homes.grok, "plugins", "pd-work");
  const shCommands = readGeneratedClaudeCommands(pluginDir, "Bash");
  assert.equal(shCommands.length, 2, `expected distinct NBSP and ASCII sh hooks with true duplicate omitted, got ${JSON.stringify(shCommands)}`);
  const shVectors = shCommands.map((cmd) =>
    parseNulArgs(execFileSync("/bin/sh", ["-c", cmd], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginDir }, encoding: "utf8" })),
  );
  assert.deepEqual(shVectors, [
    [label, "--dry-run"],
    ["report", "summary", "--dry-run"],
  ]);

  const jsCommands = readGeneratedClaudeCommands(pluginDir, "Edit");
  assert.equal(jsCommands.length, 2, `expected distinct NBSP and ASCII node hooks with true duplicate omitted, got ${JSON.stringify(jsCommands)}`);
  const jsVectors = jsCommands.map((cmd) =>
    JSON.parse(execFileSync("/bin/sh", ["-c", cmd], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginDir }, encoding: "utf8" })),
  );
  assert.deepEqual(jsVectors, [
    [label, "--dry-run"],
    ["report", "summary", "--dry-run"],
  ]);

  const pinnedCommands = readGeneratedClaudeCommands(pluginDir, "MultiEdit");
  assert.equal(
    pinnedCommands.length,
    1,
    `expected pinned #!/usr/bin/env node direct hook and explicit node hook to emit once, got ${JSON.stringify(pinnedCommands)}`,
  );
  assert.deepEqual(
    JSON.parse(execFileSync("/bin/sh", ["-c", pinnedCommands[0]], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginDir }, encoding: "utf8" })),
    [label, "--dry-run"],
  );

  // An installed ASCII-split hook with the same script bytes covers the ASCII library hook, not the NBSP one.
  const installedScript = path.join(homes.claude, "record-args.sh");
  fs.writeFileSync(installedScript, shRecorder);
  fs.chmodSync(installedScript, 0o755);
  writeClaudeCommandHook(homes, `"${installedScript}" report summary --dry-run`);
  engine.on("Work");

  const remainingSh = readGeneratedClaudeCommands(pluginDir, "Bash");
  assert.equal(remainingSh.length, 1, `expected installed ASCII hook to omit only the ASCII library hook, got ${JSON.stringify(remainingSh)}`);
  assert.deepEqual(
    parseNulArgs(execFileSync("/bin/sh", ["-c", remainingSh[0]], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginDir }, encoding: "utf8" })),
    [label, "--dry-run"],
  );

  // Unquoted trailing U+00A0 stays part of the installed argument during POSIX dedupe rather than trimming away.
  const installedSpacedJs = path.join(homes.claude, "record args.mjs");
  fs.writeFileSync(installedSpacedJs, jsRecorder);
  const installedEnvNode = path.join(homes.claude, "env node.mjs");
  fs.writeFileSync(installedEnvNode, envNodeRecorder);
  fs.chmodSync(installedEnvNode, 0o755);
  const claudeSettingsPath = path.join(homes.claude, "settings.json");
  fs.writeFileSync(
    claudeSettingsPath,
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Write", hooks: [{ type: "command", command: `"${installedScript}" --dry-run\u00a0` }] },
          { matcher: "Read", hooks: [{ type: "command", command: installedScript, args: [`${label} --dry-run`] }] },
          { matcher: "Glob", hooks: [{ type: "command", command: "echo report\u00a0#tag" }] },
          { matcher: "WebFetch", hooks: [{ type: "command", command: "sh", args: [installedSpacedJs, label, "--dry-run"] }] },
          { matcher: "MultiEdit", hooks: [{ type: "command", command: "sh", args: [installedEnvNode, label, "--dry-run"] }] },
        ],
      },
    }),
  );
  const grokConfigPath = path.join(homes.grok, "config.toml");
  fs.writeFileSync(
    grokConfigPath,
    `[[hooks.PreToolUse]]\nmatcher = "Grep"\nhooks = [{ type = "command", command = ${JSON.stringify(installedScript)}, args = [${JSON.stringify(`${label} --dry-run`)}] }]\n` +
      `[[hooks.PreToolUse]]\nmatcher = "Task"\nhooks = [{ type = "command", command = "sh", args = [${JSON.stringify(installedSpacedJs)}, ${JSON.stringify(label)}, "--dry-run"] }]\n`,
  );
  engine.on("Work");

  const writeAfterTrailingNbsp = readGeneratedClaudeCommands(pluginDir, "Write");
  assert.equal(writeAfterTrailingNbsp.length, 1, `expected trailing-NBSP installed hook to omit only the trailing-NBSP library hook, got ${JSON.stringify(writeAfterTrailingNbsp)}`);
  assert.deepEqual(
    parseNulArgs(execFileSync("/bin/sh", ["-c", writeAfterTrailingNbsp[0]], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginDir }, encoding: "utf8" })),
    ["--dry-run"],
  );

  assert.equal(
    readGeneratedClaudeCommands(pluginDir, "Read").length,
    1,
    "single-item native JSON explicit args must not cover a two-argument library hook",
  );
  assert.equal(
    readGeneratedClaudeCommands(grokPluginDir, "Grep").length,
    2,
    "single-item native Grok TOML explicit args must not cover a two-argument library hook",
  );
  assert.equal(
    readGeneratedClaudeCommands(pluginDir, "WebFetch").length,
    1,
    "native sh invocation of a spaced JS script must not suppress an approved node hook",
  );
  assert.equal(
    readGeneratedClaudeCommands(grokPluginDir, "Task").length,
    1,
    "native Grok sh invocation of a spaced JS script must not suppress an approved node hook",
  );
  assert.equal(
    readGeneratedClaudeCommands(pluginDir, "MultiEdit").length,
    1,
    "native sh invocation must not suppress an approved pinned #!/usr/bin/env node hook",
  );

  const globAfterLiteralHash = readGeneratedClaudeCommands(pluginDir, "Glob");
  assert.equal(globAfterLiteralHash.length, 1, `expected installed literal NBSP-# hook to omit its quoted library twin, got ${JSON.stringify(globAfterLiteralHash)}`);
  assert.ok(globAfterLiteralHash[0].includes("'#tag'"));

  fs.writeFileSync(
    claudeSettingsPath,
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Write", hooks: [{ type: "command", command: `"${installedScript}" --dry-run` }] },
          { matcher: "Read", hooks: [{ type: "command", command: installedScript, args: [label, "--dry-run"] }] },
          { matcher: "Glob", hooks: [{ type: "command", command: "echo report #tag" }] },
          { matcher: "WebFetch", hooks: [{ type: "command", command: "node", args: [installedSpacedJs, label, "--dry-run"] }] },
          { matcher: "MultiEdit", hooks: [{ type: "command", command: `"${installedEnvNode}" ${label} --dry-run` }] },
        ],
      },
    }),
  );
  fs.writeFileSync(
    grokConfigPath,
    `[[hooks.PreToolUse]]\nmatcher = "Grep"\nhooks = [{ type = "command", command = ${JSON.stringify(installedScript)}, args = [${JSON.stringify(label)}, "--dry-run"] }]\n` +
      `[[hooks.PreToolUse]]\nmatcher = "Task"\nhooks = [{ type = "command", command = "node", args = [${JSON.stringify(installedSpacedJs)}, ${JSON.stringify(label)}, "--dry-run"] }]\n`,
  );
  engine.on("Work");

  const writeAfterPlain = readGeneratedClaudeCommands(pluginDir, "Write");
  assert.equal(writeAfterPlain.length, 1, `expected plain installed hook to keep the trailing-NBSP library hook, got ${JSON.stringify(writeAfterPlain)}`);
  assert.deepEqual(
    parseNulArgs(execFileSync("/bin/sh", ["-c", writeAfterPlain[0]], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginDir }, encoding: "utf8" })),
    ["--dry-run\u00a0"],
  );

  assert.equal(
    readGeneratedClaudeCommands(pluginDir, "Read").length,
    0,
    "matching two-item native JSON explicit args must omit its true duplicate library hook",
  );
  const grepAfterMatch = readGeneratedClaudeCommands(grokPluginDir, "Grep");
  assert.equal(grepAfterMatch.length, 1, `expected matching native Grok TOML explicit args to omit only the NBSP library hook, got ${JSON.stringify(grepAfterMatch)}`);
  assert.deepEqual(
    parseNulArgs(execFileSync("/bin/sh", ["-c", grepAfterMatch[0]], { env: { ...process.env, CLAUDE_PLUGIN_ROOT: grokPluginDir }, encoding: "utf8" })),
    ["report", "summary", "--dry-run"],
  );
  assert.equal(
    readGeneratedClaudeCommands(pluginDir, "WebFetch").length,
    0,
    "matching native node invocation of a spaced JS script must omit its true duplicate library hook",
  );
  assert.equal(
    readGeneratedClaudeCommands(grokPluginDir, "Task").length,
    0,
    "matching native Grok node invocation of a spaced JS script must omit its true duplicate library hook",
  );
  assert.equal(
    readGeneratedClaudeCommands(pluginDir, "MultiEdit").length,
    1,
    "unpinned native #!/usr/bin/env node hook must not suppress an approved pinned library hook",
  );

  assert.equal(
    readGeneratedClaudeCommands(pluginDir, "Glob").length,
    2,
    "a real POSIX # comment must not be treated as a literal data argument",
  );

  // Target-only POSIX dedupe distinguishes U+00A0 from ASCII split, matches quoted equivalents, and preserves shell expansions.
  const nbspTarget = comparableHookIdentity("PreToolUse", "Bash", "command", "/bin/echo report\u00a0summary --dry-run").sha256;
  const quotedNbspTarget = comparableHookIdentity("PreToolUse", "Bash", "command", "/bin/echo 'report\u00a0summary' --dry-run").sha256;
  const asciiTarget = comparableHookIdentity("PreToolUse", "Bash", "command", "/bin/echo report summary --dry-run").sha256;
  const tildeTarget = comparableHookIdentity("PreToolUse", "Bash", "command", "/bin/echo ~/logs").sha256;
  const quotedTildeTarget = comparableHookIdentity("PreToolUse", "Bash", "command", "/bin/echo '~/logs'").sha256;
  assert.equal(nbspTarget, quotedNbspTarget);
  assert.notEqual(nbspTarget, asciiTarget);
  assert.notEqual(tildeTarget, quotedTildeTarget);

  const scriptSample = Buffer.from("#!/bin/sh -e\necho ok\n");
  assert.notEqual(
    comparableHookIdentity("PreToolUse", "Bash", "command", "run.sh", null, scriptSample, "", [], null, ["/bin/sh", "-e"]).sha256,
    comparableHookIdentity("PreToolUse", "Bash", "command", "run.sh", null, scriptSample, "", [], null, ["/bin/sh"]).sha256,
  );
});

// Formal verification (Bounded check):
// On POSIX, for every combination of space, tab, and U+00A0 across two unquoted argument joins (9 cases),
// both installed and library Test Hook paths (18 cases total) preserve U+00A0 within its argument, split only
// on space and tab, emit matching POSIX commands for library hooks, and deliver the exact argument vector /bin/sh delivers.
test("formal bounded check: all 9 space, tab, and U+00A0 combinations across installed and library POSIX hooks", async (t) => {
  if (process.platform === "win32") {
    t.skip("needs macOS or Linux");
    return;
  }

  const { root, homes } = makeScratchHomes(t);
  const recorderSource = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";
  const recorder = path.join(root, "record-args.mjs");
  fs.writeFileSync(recorder, recorderSource);
  const engine = openHookEngine(homes);

  const separators = [" ", "\t", "\u00a0"] as const;
  const parts = ["alpha", "beta", "gamma"] as const;
  const cases: Array<{ matcher: string; expected: string[]; installedCommand: string; libraryCommand: string }> = [];

  for (const first of separators) {
    for (const second of separators) {
      // Expected vector derived directly from the POSIX blank rule (space and tab split; U+00A0 joins).
      const expected: string[] = [parts[0]];
      if (first === "\u00a0") expected[expected.length - 1] += first + parts[1];
      else expected.push(parts[1]);
      if (second === "\u00a0") expected[expected.length - 1] += second + parts[2];
      else expected.push(parts[2]);

      const joined = `${parts[0]}${first}${parts[1]}${second}${parts[2]}`;
      cases.push({
        matcher: `Case${cases.length}`,
        expected,
        installedCommand: `"${process.execPath}" "${recorder}" ${joined}`,
        libraryCommand: `node "\${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs" ${joined}`,
      });
    }
  }

  const scriptFiles = { "scripts/record-args.mjs": { content: recorderSource } };
  const packDir = createLibraryHookPack(
    root,
    "bounded-library-pack",
    scriptFiles,
    cases.map(({ matcher, libraryCommand }) => ({ matcher, command: libraryCommand })),
  );
  engine.add(packDir, []);
  const libraryParts = engine.parts() as Array<{ kind: string; command?: string; launch?: string[]; writes?: { claude?: { command?: string } } }>;
  const libraryHooks = engine.hooks({ sourceKind: "library" });

  let checkedInstalled = 0;
  let checkedLibrary = 0;

  for (const item of cases) {
    writeClaudeCommandHook(homes, item.installedCommand);
    const [hook] = engine.hooks({ harness: "claude", sourceKind: "installed" });
    assert.ok(hook);

    const preview = engine.previewHookTest(hook.id);
    assert.equal(preview.runnable, true);
    assert.equal(preview.useShell, false);
    assert.deepEqual(preview.argv, [process.execPath, recorder, ...item.expected]);

    const result = await engine.runHookTest(hook.id, { confirmed: true, previewHash: preview.previewHash });
    assert.equal(result.exitCode, 0);
    const actual = JSON.parse(result.stdout);
    assert.deepEqual(actual, item.expected);

    const shellArgv = JSON.parse(execFileSync("/bin/sh", ["-c", item.installedCommand], { encoding: "utf8" }));
    assert.deepEqual(actual, shellArgv);
    checkedInstalled += 1;

    const libPart = libraryParts.find((entry) => entry.kind === "hook" && entry.command === item.libraryCommand);
    assert.ok(libPart);
    assert.deepEqual(libPart.launch, ["node", "${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs", ...item.expected]);

    const libHook = libraryHooks.find((entry) => entry.matcher === item.matcher);
    assert.ok(libHook);
    const libPreview = engine.previewHookTest(libHook.id);
    assert.equal(libPreview.runnable, true);
    assert.equal(libPreview.useShell, false);
    assert.deepEqual(libPreview.argv?.slice(2), item.expected);

    const libResult = await engine.runHookTest(libHook.id, { confirmed: true, previewHash: libPreview.previewHash });
    assert.equal(libResult.exitCode, 0);
    const libActual = JSON.parse(libResult.stdout);
    assert.deepEqual(libActual, item.expected);

    const libShellArgv = JSON.parse(
      execFileSync("/bin/sh", ["-c", item.libraryCommand], {
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: packDir },
        encoding: "utf8",
      }),
    );
    assert.deepEqual(libActual, libShellArgv);

    const emittedOut = JSON.parse(runEmittedClaudeCommand(root, libPart.writes!.claude!.command!, scriptFiles));
    assert.deepEqual(emittedOut, item.expected);
    checkedLibrary += 1;
  }

  assert.equal(checkedInstalled, 9);
  assert.equal(checkedLibrary, 9);
});

test("needsShellExecution uses POSIX blanks for keywords and retains conservative # and Windows rules; launchOf keeps prior inline shell classification", () => {
  assert.equal(needsShellExecution("node /tmp/hook.mjs report\u00a0#tag", "linux"), true);
  assert.equal(needsShellExecution("node /tmp/hook.mjs report #comment", "linux"), true);
  assert.equal(needsShellExecution("node /tmp/hook.mjs report\t#comment", "linux"), true);
  assert.equal(needsShellExecution("#comment", "linux"), true);
  assert.equal(needsShellExecution("if\u00a0true", "linux"), false);
  assert.equal(needsShellExecution("if true", "linux"), true);
  assert.equal(needsShellExecution("FOO=bar\u00a0baz node /tmp/hook.mjs", "linux"), true);

  assert.equal(needsShellExecution("node C:\\hook.mjs report\u00a0#tag", "win32"), true);
  assert.equal(needsShellExecution('node "C:\\Program Files\\hook.mjs" --dry-run', "win32"), false);

  assert.deepEqual(launchOf(["sh", "-c", "npx\u00a0pkg"]), { runner: "npx", unverified: false });
});
