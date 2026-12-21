import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveApprovals } from "../src/approvals.ts";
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

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function legacyLibraryHookApproval(
  packId: string,
  event: string,
  matcher: string,
  entry: Record<string, unknown>,
  program: string,
  unitDir: string,
  scriptFiles: Record<string, string>,
): { key: string; hash: string } {
  const declaration = `${event}/${sha256Hex(canonicalJson({ matcher, entry })).slice(0, 16)}`;
  const key = `${declaration}/0`;
  const unit = createHash("sha256");
  for (const relative of Object.keys(scriptFiles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    unit.update(`${relative}\0${sha256Hex(Buffer.from(scriptFiles[relative], "utf8"))}\0`);
  }
  const hash = createHash("sha256");
  for (const item of [packId, ".", "hook", "hooks/hooks.json", key, canonicalJson({ event, matcher, entry }), program, ""]) {
    hash.update(`${item}\0`);
  }
  hash.update(`${unitDir}\0${unit.digest("hex")}\0`);
  return { key, hash: hash.digest("hex") };
}

function createLibraryHookPack(
  root: string,
  name: string,
  hookFiles: Record<string, string>,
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
  for (const [relative, content] of Object.entries(hookFiles)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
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

function runEmittedClaudeCommand(root: string, claudeCommand: string, scriptFiles: Record<string, string>): string {
  const aliasMatch = /\/parts\/([0-9a-f]+)\//.exec(claudeCommand);
  assert.ok(aliasMatch, `expected emitted Claude command to place files under parts/<alias>/, got ${JSON.stringify(claudeCommand)}`);
  const stageRoot = path.join(root, `claude-stage-${aliasMatch[1]}`);
  for (const [relative, content] of Object.entries(scriptFiles)) {
    const dest = path.join(stageRoot, "parts", aliasMatch[1], relative);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  return execFileSync("/bin/sh", ["-c", claudeCommand], {
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: stageRoot },
    encoding: "utf8",
  });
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

test("library hooks preserve unquoted non-breaking spaces in checks, emission, Test Hook, and selective approval renewal", async (t) => {
  if (process.platform === "win32") {
    t.skip("needs macOS or Linux");
    return;
  }

  const { root, homes } = makeScratchHomes(t);
  const recorderSource = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";
  const decoySource = "process.stdout.write(JSON.stringify(['wrong-decoy']));\n";
  const scriptFiles: Record<string, string> = {
    "scripts/record-args.mjs": recorderSource,
    "scripts/my": decoySource,
    "scripts/my\u00a0hook.mjs": recorderSource,
  };
  const label = "report\u00a0summary";
  const affectedArgCommand = `node "\${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs" ${label} --dry-run`;
  const quotedArgCommand = `node "\${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs" "${label}" --dry-run`;
  const plainCommand = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs" --dry-run';
  const affectedScriptCommand = "node ${CLAUDE_PLUGIN_ROOT}/scripts/my\u00a0hook.mjs --ok";
  const hashArgCommand = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs" report\u00a0#tag';

  const packDir = createLibraryHookPack(root, "nbsp-library-pack", scriptFiles, [
    { matcher: "Bash", command: affectedArgCommand },
    { matcher: "Edit", command: quotedArgCommand },
    { matcher: "Write", command: plainCommand },
    { matcher: "Read", command: affectedScriptCommand },
    { matcher: "Glob", command: hashArgCommand },
  ]);

  const engine = openHookEngine(homes);
  const pack = engine.add(packDir, []);

  type DescribedPart = {
    id: string;
    kind: string;
    command?: string;
    launch?: string[];
    program?: string;
    hash?: string;
    status?: string;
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

  // 1. Unquoted NBSP argument is preserved through checking, emission, and Test Hook.
  const affectedArgPart = partFor(affectedArgCommand);
  const affectedArgHook = hookFor("Bash");
  assert.deepEqual(affectedArgPart.launch, ["node", "${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs", label, "--dry-run"]);
  const claudeArgCommand = affectedArgPart.writes?.claude?.command;
  assert.ok(claudeArgCommand?.includes(`'${label}' --dry-run`), `expected Claude command to single-quote ${JSON.stringify(label)}, got ${JSON.stringify(claudeArgCommand)}`);
  assert.ok(affectedArgPart.writes?.codex?.command?.includes(`'${label}' --dry-run`));
  assert.ok(affectedArgPart.writes?.codex?.commandWindows?.includes(`'${label}' '--dry-run'`));
  assert.match(affectedArgPart.writes?.antigravity?.leftOut ?? "", /need quoting/i);
  assert.deepEqual(JSON.parse(runEmittedClaudeCommand(root, claudeArgCommand!, scriptFiles)), [label, "--dry-run"]);

  const argPreview = engine.previewHookTest(affectedArgHook.id);
  assert.equal(argPreview.runnable, true);
  assert.equal(argPreview.useShell, false);
  assert.deepEqual(argPreview.argv?.slice(2), [label, "--dry-run"]);
  assert.ok(argPreview.resolvedCommand?.endsWith(` "${label}" --dry-run`));
  const argResult = await engine.runHookTest(affectedArgHook.id, { confirmed: true, previewHash: argPreview.previewHash });
  assert.equal(argResult.exitCode, 0);
  assert.deepEqual(JSON.parse(argResult.stdout), [label, "--dry-run"]);
  const rawShellOut = execFileSync("/bin/sh", ["-c", affectedArgCommand], {
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: packDir },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(argResult.stdout), JSON.parse(rawShellOut));

  // 2. Unquoted NBSP script path resolves and runs scripts/my\u00a0hook.mjs instead of decoy scripts/my.
  const affectedScriptPart = partFor(affectedScriptCommand);
  const affectedScriptHook = hookFor("Read");
  assert.deepEqual(affectedScriptPart.launch, ["node", "${CLAUDE_PLUGIN_ROOT}/scripts/my\u00a0hook.mjs", "--ok"]);
  const claudeScriptCommand = affectedScriptPart.writes?.claude?.command;
  assert.ok(claudeScriptCommand?.includes("/scripts/my\u00a0hook.mjs' --ok"));
  assert.deepEqual(JSON.parse(runEmittedClaudeCommand(root, claudeScriptCommand!, scriptFiles)), ["--ok"]);
  const scriptPreview = engine.previewHookTest(affectedScriptHook.id);
  assert.equal(scriptPreview.runnable, true);
  assert.equal(scriptPreview.useShell, false);
  assert.ok(scriptPreview.scriptPath?.endsWith(`${path.sep}scripts${path.sep}my\u00a0hook.mjs`));
  const scriptResult = await engine.runHookTest(affectedScriptHook.id, { confirmed: true, previewHash: scriptPreview.previewHash });
  assert.equal(scriptResult.exitCode, 0);
  assert.deepEqual(JSON.parse(scriptResult.stdout), ["--ok"]);

  // 3. Unquoted NBSP before # stays one literal word in POSIX sh and is single-quoted on emission.
  const hashPart = partFor(hashArgCommand);
  const hashHook = hookFor("Glob");
  assert.deepEqual(hashPart.launch, ["node", "${CLAUDE_PLUGIN_ROOT}/scripts/record-args.mjs", "report\u00a0#tag"]);
  assert.ok(hashPart.writes?.claude?.command?.includes("'report\u00a0#tag'"));
  assert.deepEqual(JSON.parse(runEmittedClaudeCommand(root, hashPart.writes!.claude!.command!, scriptFiles)), ["report\u00a0#tag"]);
  const hashPreview = engine.previewHookTest(hashHook.id);
  assert.equal(hashPreview.runnable, true);
  assert.equal(hashPreview.useShell, false);
  assert.deepEqual(hashPreview.argv?.slice(2), ["report\u00a0#tag"]);
  const hashResult = await engine.runHookTest(hashHook.id, { confirmed: true, previewHash: hashPreview.previewHash });
  assert.equal(hashResult.exitCode, 0);
  assert.deepEqual(JSON.parse(hashResult.stdout), ["report\u00a0#tag"]);

  // 4. Approvals stay valid when effective argv is unchanged, and require fresh approval only where argv changed.
  const program = affectedArgPart.program!;
  assert.ok(program);
  const quotedPart = partFor(quotedArgCommand);
  const plainPart = partFor(plainCommand);

  const legacyAffectedArg = legacyLibraryHookApproval(pack.id, "PreToolUse", "Bash", { type: "command", command: affectedArgCommand }, program, "scripts/", scriptFiles);
  const legacyQuoted = legacyLibraryHookApproval(pack.id, "PreToolUse", "Edit", { type: "command", command: quotedArgCommand }, program, "scripts/", scriptFiles);
  const legacyPlain = legacyLibraryHookApproval(pack.id, "PreToolUse", "Write", { type: "command", command: plainCommand }, program, "scripts/", scriptFiles);
  const legacyAffectedScript = legacyLibraryHookApproval(pack.id, "PreToolUse", "Read", { type: "command", command: affectedScriptCommand }, program, "scripts/", scriptFiles);

  assert.equal(quotedPart.hash, legacyQuoted.hash, "already-quoted NBSP hook must keep its pre-change approval hash");
  assert.equal(plainPart.hash, legacyPlain.hash, "unaffected hook must keep its pre-change approval hash");
  assert.notEqual(affectedArgPart.hash, legacyAffectedArg.hash, "hook whose unquoted NBSP argument changed must invalidate its prior approval hash");
  assert.notEqual(affectedScriptPart.hash, legacyAffectedScript.hash, "hook whose unquoted NBSP script path changed must invalidate its prior approval hash");

  saveApprovals(homes.packdeck, [
    { id: affectedArgPart.id, packId: pack.id, kind: "hook", config: "hooks/hooks.json", key: legacyAffectedArg.key, hash: legacyAffectedArg.hash, command: affectedArgCommand, at: "2026-01-01T00:00:00.000Z" },
    { id: quotedPart.id, packId: pack.id, kind: "hook", config: "hooks/hooks.json", key: legacyQuoted.key, hash: legacyQuoted.hash, command: quotedArgCommand, at: "2026-01-01T00:00:00.000Z" },
    { id: plainPart.id, packId: pack.id, kind: "hook", config: "hooks/hooks.json", key: legacyPlain.key, hash: legacyPlain.hash, command: plainCommand, at: "2026-01-01T00:00:00.000Z" },
    { id: affectedScriptPart.id, packId: pack.id, kind: "hook", config: "hooks/hooks.json", key: legacyAffectedScript.key, hash: legacyAffectedScript.hash, command: affectedScriptCommand, at: "2026-01-01T00:00:00.000Z" },
  ]);

  assert.equal(hookFor("Edit").approvalStatus, "allowed");
  assert.equal(hookFor("Write").approvalStatus, "allowed");
  assert.equal(hookFor("Bash").approvalStatus, "changed");
  assert.equal(hookFor("Read").approvalStatus, "changed");

  assert.throws(() => engine.allowPart(affectedArgPart.id, legacyAffectedArg.hash), /changed since it was shown/);
  assert.throws(() => engine.allowPart(affectedScriptPart.id, legacyAffectedScript.hash), /changed since it was shown/);

  engine.allowPart(affectedArgPart.id, affectedArgPart.hash!);
  engine.allowPart(affectedScriptPart.id, affectedScriptPart.hash!);
  assert.equal(hookFor("Bash").approvalStatus, "allowed");
  assert.equal(hookFor("Read").approvalStatus, "allowed");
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

  const scriptFiles = { "scripts/record-args.mjs": recorderSource };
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
    // Installed POSIX hook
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

    // Library hook checking, emission, and Test Hook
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
