import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { loadStashedHooks } from "../src/hooks.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";

function makeTempEnv(): { root: string; homes: Homes; env: NodeJS.ProcessEnv; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-hooks-"));
  const base = defaultHomes(root);
  const grokSystem = path.join(root, "etc-grok");
  const homes: Homes = { ...base, grokSystem };
  fs.mkdirSync(homes.packdeck, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.mkdirSync(homes.pi!, { recursive: true });
  fs.mkdirSync(homes.copilot!, { recursive: true });
  fs.mkdirSync(homes.kimi!, { recursive: true });
  fs.mkdirSync(homes.kimiCode!, { recursive: true });
  fs.mkdirSync(homes.opencode!, { recursive: true });
  fs.mkdirSync(homes.cursor!, { recursive: true });
  fs.mkdirSync(homes.agents!, { recursive: true });

  // Clear inherited PACKDECK_* / harness home overrides so spawned CLI runs stay within this fixture.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:PACKDECK_(?:HOME|REGISTER_CLI|.*_(?:HOME|SKILLS|DIR))|CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|PI_CODING_AGENT_DIR|HOME|USERPROFILE)$/i.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, {
    HOME: root,
    USERPROFILE: root,
    PACKDECK_HOME: homes.packdeck,
    PACKDECK_ACCOUNTS_HOME: path.join(root, "accounts"),
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_GROK_SYSTEM_DIR: grokSystem,
    PACKDECK_PI_HOME: homes.pi!,
    PACKDECK_COPILOT_HOME: homes.copilot!,
    PACKDECK_KIMI_HOME: homes.kimi!,
    PACKDECK_KIMI_CODE_HOME: homes.kimiCode!,
    PACKDECK_OPENCODE_HOME: homes.opencode!,
    PACKDECK_CURSOR_HOME: homes.cursor!,
    PACKDECK_AGENTS_HOME: homes.agents!,
    PACKDECK_REGISTER_CLI: "0",
  });
  for (const skillRoot of homes.skillRoots) {
    env[`PACKDECK_${skillRoot.id.toUpperCase().replace(/-/g, "_")}_SKILLS`] = skillRoot.path;
  }
  return {
    root,
    homes,
    env,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function openTestEngine(homes: Homes) {
  return openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
    registerWithCli: false,
  });
}

function createLibraryHookPack(root: string, name = "hook-pack"): string {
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
  const scriptPath = path.join(dir, "hooks", "audit.sh");
  fs.writeFileSync(scriptPath, "#!/bin/sh\necho audit\n");
  fs.chmodSync(scriptPath, 0o755);
  fs.writeFileSync(
    path.join(dir, "hooks", "hooks.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/audit.sh", timeout: 15 }],
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  return dir;
}

test("scans hooks across all supported harnesses, shared roots, policies, and library packs", () => {
  const { root, homes, cleanup } = makeTempEnv();
  try {
    // 1. Claude settings.json + settings.local.json
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo claude-main" }] }],
        },
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(homes.claude, "settings.local.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "echo claude-local" }] }],
        },
      }, null, 2),
    );

    // 2. Grok hooks/*.json, config.toml, managed_config.toml, system enforced requirements.toml
    fs.mkdirSync(path.join(homes.grok, "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(homes.grok, "hooks", "audit.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo grok-json" }] }],
        },
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(homes.grok, "config.toml"),
      '[[hooks.PostToolUse]]\nmatcher = "Write"\nhooks = [{ type = "command", command = "echo grok-toml", timeout = 5 }]\n',
    );
    fs.mkdirSync(homes.grokSystem!, { recursive: true });
    fs.writeFileSync(
      path.join(homes.grokSystem!, "requirements.toml"),
      '[[hooks.PreToolUse]]\nmatcher = ".*"\nhooks = [{ type = "command", command = "echo system-policy", fail_closed = true }]\n',
    );

    // 3. Codex hooks.json + standalone script
    fs.writeFileSync(
      path.join(homes.codex, "hooks.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "echo codex-stop" }] }],
        },
      }, null, 2),
    );
    fs.mkdirSync(path.join(homes.codex, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(homes.codex, "hooks", "check.sh"), "#!/bin/sh\necho codex-script\n");

    // 4. Antigravity named-group hooks.json
    fs.writeFileSync(
      path.join(homes.gemini, "hooks.json"),
      JSON.stringify({
        "safety-gate": {
          PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo agy-gate", timeout: 10 }] }],
          SessionStart: [{ type: "command", command: "echo agy-start" }],
        },
      }, null, 2),
    );

    // 5. Pi extensions
    fs.mkdirSync(path.join(homes.pi!, "extensions", "pkg-ext"), { recursive: true });
    fs.writeFileSync(path.join(homes.pi!, "extensions", "guard.ts"), "export default function () {}\n");
    fs.writeFileSync(path.join(homes.pi!, "extensions", "pkg-ext", "index.ts"), "export default function () {}\n");

    // 6. Copilot CLI
    fs.writeFileSync(
      path.join(homes.copilot!, "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo copilot" }] }] } }, null, 2),
    );

    // 7. Kimi & Kimi Code TOML hooks
    fs.writeFileSync(
      path.join(homes.kimi!, "config.toml"),
      '[[hooks]]\nevent = "PreToolUse"\nmatcher = "Shell"\ncommand = "echo kimi-hook"\n',
    );
    fs.writeFileSync(
      path.join(homes.kimiCode!, "config.toml"),
      '[[hooks]]\nevent = "Stop"\ncommand = "echo kimi-code-hook"\n',
    );

    // 8. OpenCode JSONC + plugins
    fs.writeFileSync(
      path.join(homes.opencode!, "opencode.jsonc"),
      '// OpenCode config\n{\n  "hooks": {\n    "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo opencode-hook" }] }],\n  },\n}\n',
    );
    fs.mkdirSync(path.join(homes.opencode!, "plugins"), { recursive: true });
    fs.writeFileSync(path.join(homes.opencode!, "plugins", "logger.ts"), "export const plugin = {};\n");

    // 9. Cursor hooks.json
    fs.writeFileSync(
      path.join(homes.cursor!, "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command: "echo cursor-hook" }] }] } }, null, 2),
    );

    // 10. Shared ~/.agents/hooks.json
    fs.writeFileSync(
      path.join(homes.agents!, "hooks.json"),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo shared-agent-hook" }] }] } }, null, 2),
    );

    const engine = openTestEngine(homes);
    const packDir = createLibraryHookPack(root);
    engine.add(packDir, []);

    const hooks = engine.hooks();
    const roots = new Set(hooks.map((h) => h.rootId));
    for (const expected of [
      "claude",
      "grok",
      "grok-system",
      "codex",
      "gemini",
      "pi",
      "copilot",
      "kimi",
      "kimi-code",
      "opencode",
      "cursor",
      "agents",
    ]) {
      assert.ok(roots.has(expected), `expected hooks from rootId=${expected}, got ${[...roots].join(", ")}`);
    }
    assert.ok(hooks.some((h) => h.sourceKind === "library" && h.approvalStatus === "needs-yes"));
    assert.ok(hooks.some((h) => h.sourceKind === "policy" && h.enforced === true));
    assert.ok(hooks.some((h) => h.rootId === "pi" && h.kind === "extension" && h.name === "guard.ts"));
    assert.ok(hooks.some((h) => h.rootId === "opencode" && h.kind === "extension" && h.name === "logger.ts"));
    assert.ok(hooks.some((h) => h.rootId === "gemini" && h.groupName === "safety-gate" && h.event === "PreToolUse"));
    assert.ok(hooks.some((h) => h.rootId === "gemini" && h.groupName === "safety-gate" && h.event === "SessionStart"));
  } finally {
    cleanup();
  }
});

test("native toggles work for Antigravity hooks.json, Grok disabled-hooks, and Pi extensions while refusing enforced Grok policies", () => {
  const { homes, cleanup } = makeTempEnv();
  try {
    // Antigravity hooks.json
    const agyFile = path.join(homes.gemini, "hooks.json");
    const agyOriginal = JSON.stringify({
      "safety-gate": {
        PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo safe" }] }],
      },
      "other-group": {
        SessionStart: [{ type: "command", command: "echo keep-me" }],
      },
    }, null, 2) + "\n";
    fs.writeFileSync(agyFile, agyOriginal);

    // Grok hooks/*.json + config.toml + enforced system requirements + signed user requirements
    fs.mkdirSync(path.join(homes.grok, "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(homes.grok, "hooks", "audit.json"),
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo grok-audit" }] }] },
      }, null, 2),
    );
    fs.writeFileSync(
      path.join(homes.grok, "config.toml"),
      '[[hooks.PostToolUse]]\nmatcher = "Write"\nhooks = [{ type = "command", command = "echo grok-post" }]\n',
    );
    fs.writeFileSync(
      path.join(homes.grok, "disabled-hooks"),
      "# user comment\nexisting/custom:Stop[0].hooks[0]\n",
    );
    fs.mkdirSync(homes.grokSystem!, { recursive: true });
    fs.writeFileSync(
      path.join(homes.grokSystem!, "requirements.toml"),
      '[[hooks.PreToolUse]]\nmatcher = ".*"\nhooks = [{ type = "command", command = "echo enforced-sys" }]\n',
    );
    fs.writeFileSync(
      path.join(homes.grok, "requirements.toml"),
      '[[hooks.PreToolUse]]\nmatcher = ".*"\nhooks = [{ type = "command", command = "echo enforced-signed" }]\n',
    );
    fs.writeFileSync(path.join(homes.grok, "requirements.toml.sig"), "signature-bytes\n");

    // Pi extension
    fs.mkdirSync(path.join(homes.pi!, "extensions"), { recursive: true });
    const piExt = path.join(homes.pi!, "extensions", "guard.ts");
    fs.writeFileSync(piExt, "export default function () {}\n");

    const engine = openTestEngine(homes);
    const all = engine.hooks();

    // 1. Antigravity native toggle
    const agyHook = all.find((h) => h.groupName === "safety-gate")!;
    assert.equal(agyHook.states[0].status, "on");
    assert.equal(agyHook.states[0].mode, "config");
    const agyOff = engine.toggleHook(agyHook.id, false);
    assert.equal(agyOff.changed, true);
    assert.equal(agyOff.hook.states[0].status, "off-packdeck");
    const agyDocOff = JSON.parse(fs.readFileSync(agyFile, "utf8"));
    assert.equal(agyDocOff["safety-gate"].enabled, false);
    assert.equal(agyDocOff["other-group"].enabled, undefined);

    // 2. Grok native disabled-hooks toggle
    const grokJsonHook = all.find((h) => h.grokHookName === "global/audit:PreToolUse[0].hooks[0]")!;
    const grokTomlHook = all.find((h) => h.grokHookName === "config.toml:PostToolUse[0].hooks[0]")!;
    const grokOff = engine.toggleHook(grokJsonHook.id, false);
    assert.equal(grokOff.changed, true);
    assert.equal(grokOff.hook.states[0].status, "off-packdeck");
    engine.toggleHook(grokTomlHook.id, false);
    const disabledText = fs.readFileSync(path.join(homes.grok, "disabled-hooks"), "utf8");
    assert.match(disabledText, /# user comment/);
    assert.match(disabledText, /existing\/custom:Stop\[0\]\.hooks\[0\]/);
    assert.match(disabledText, /global\/audit:PreToolUse\[0\]\.hooks\[0\]/);
    assert.match(disabledText, /config\.toml:PostToolUse\[0\]\.hooks\[0\]/);

    // 3. Enforced system and signed user requirements MUST refuse disable
    const sysEnforced = all.find((h) => h.rootId === "grok-system")!;
    const signedEnforced = all.find((h) => h.grokHookName?.startsWith("requirements/signed:"))!;
    assert.equal(sysEnforced.enforced, true);
    assert.equal(signedEnforced.enforced, true);
    assert.throws(() => engine.toggleHook(sysEnforced.id, false), /cannot be disabled|enforced/i);
    assert.throws(() => engine.toggleHook(signedEnforced.id, false), /cannot be disabled|enforced/i);

    // 4. Pi native settings.json extensions toggle
    const piHook = all.find((h) => h.id === "pi:ext:guard.ts")!;
    assert.equal(piHook.states[0].mode, "config");
    const piOff = engine.toggleHook(piHook.id, false);
    assert.equal(piOff.changed, true);
    assert.equal(piOff.hook.states[0].status, "off-packdeck");
    const piSettings = JSON.parse(fs.readFileSync(path.join(homes.pi!, "settings.json"), "utf8"));
    assert.deepEqual(piSettings.extensions, [`-${piExt}`]);

    // 5. Full restore puts every native config back cleanly
    engine.restore(true);
    assert.equal(JSON.parse(fs.readFileSync(agyFile, "utf8"))["safety-gate"].enabled, undefined);
    const restoredDisabled = fs.readFileSync(path.join(homes.grok, "disabled-hooks"), "utf8");
    assert.equal(restoredDisabled, "# user comment\nexisting/custom:Stop[0].hooks[0]\n");
    assert.equal(fs.existsSync(path.join(homes.pi!, "settings.json")), false);
  } finally {
    cleanup();
  }
});

test("reversible stash handles inline JSON and TOML hooks, preserves hand-edits, and quarantines standalone hook files", () => {
  const { homes, cleanup } = makeTempEnv();
  try {
    // Claude inline JSON with unrelated settings and two hooks
    const claudeFile = path.join(homes.claude, "settings.json");
    const claudeBefore = JSON.stringify({
      theme: "dark",
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "echo hook-one" },
              { type: "command", command: "echo hook-two" },
            ],
          },
        ],
      },
    }, null, 2) + "\n";
    fs.writeFileSync(claudeFile, claudeBefore);

    // Kimi inline TOML with unrelated config
    const kimiFile = path.join(homes.kimi!, "config.toml");
    const kimiBefore = 'model = "kimi-k2"\n\n[[hooks]]\nevent = "PreToolUse"\nmatcher = "Shell"\ncommand = "echo kimi-one"\n';
    fs.writeFileSync(kimiFile, kimiBefore);

    // Standalone Codex hook script
    fs.mkdirSync(path.join(homes.codex, "hooks"), { recursive: true });
    const codexScript = path.join(homes.codex, "hooks", "guard.sh");
    const scriptContent = "#!/bin/sh\necho codex-guard\n";
    fs.writeFileSync(codexScript, scriptContent);

    const engine = openTestEngine(homes);
    const initial = engine.hooks();
    const claudeOne = initial.find((h) => h.command === "echo hook-one")!;
    const claudeTwo = initial.find((h) => h.command === "echo hook-two")!;
    const kimiHook = initial.find((h) => h.command === "echo kimi-one")!;
    const standalone = initial.find((h) => h.id === "codex:file:hooks/guard.sh")!;

    // Stash hook-one and kimiHook; quarantine standalone
    engine.toggleHook(claudeOne.id, false);
    engine.toggleHook(kimiHook.id, false);
    engine.toggleHook(standalone.id, false);

    assert.equal(loadStashedHooks(homes.packdeck).length, 2);
    assert.equal(fs.existsSync(codexScript), false);
    assert.ok(!fs.readFileSync(claudeFile, "utf8").includes("echo hook-one"));
    assert.ok(fs.readFileSync(claudeFile, "utf8").includes("echo hook-two"));
    assert.ok(!fs.readFileSync(kimiFile, "utf8").includes("echo kimi-one"));
    assert.ok(fs.readFileSync(kimiFile, "utf8").includes('model = "kimi-k2"'));

    // Stashed and quarantined hooks remain visible and readable
    const afterOff = engine.hooks();
    assert.equal(afterOff.find((h) => h.id === claudeOne.id)?.stashed, true);
    assert.equal(afterOff.find((h) => h.id === standalone.id)?.quarantined, true);
    assert.match(engine.readHook(claudeOne.id).content, /echo hook-one/);
    assert.equal(engine.readHook(standalone.id).content, scriptContent);

    // Hand-edit unrelated key in Claude settings.json while hook-one is stashed
    const edited = JSON.parse(fs.readFileSync(claudeFile, "utf8"));
    edited.customFlag = true;
    fs.writeFileSync(claudeFile, JSON.stringify(edited, null, 2) + "\n");

    // Re-enabling hook-one structurally merges it back while preserving customFlag AND hook-two
    engine.toggleHook(claudeOne.id, true);
    const claudeRestored = JSON.parse(fs.readFileSync(claudeFile, "utf8"));
    assert.equal(claudeRestored.customFlag, true);
    assert.equal(claudeRestored.theme, "dark");
    assert.equal(claudeRestored.hooks.PreToolUse[0].hooks.length, 2);

    // Stash claudeTwo then restore everything with packdeck restore
    engine.toggleHook(claudeTwo.id, false);
    engine.restore(true);

    // Kimi exact bytes restored, standalone script exact bytes restored, claudeTwo restored, stash empty
    assert.equal(fs.readFileSync(kimiFile, "utf8"), kimiBefore);
    assert.equal(fs.readFileSync(codexScript, "utf8"), scriptContent);
    assert.equal(loadStashedHooks(homes.packdeck).length, 0);
    assert.equal(JSON.parse(fs.readFileSync(claudeFile, "utf8")).hooks.PreToolUse[0].hooks.length, 2);
  } finally {
    cleanup();
  }
});

test("library hooks enforce PACK-37 hash-bound approvals across engine, panel IPC, and CLI", () => {
  const { root, homes, env, cleanup } = makeTempEnv();
  try {
    const packDir = createLibraryHookPack(root);
    const engine = openTestEngine(homes);
    engine.add(packDir, []);
    const panel = createPanelRequests(engine);

    const hooks = panel["packdeck.hooks.list"]({ sourceKind: "library" });
    assert.equal(hooks.length, 1);
    const hook = hooks[0];
    assert.equal(hook.approvalStatus, "needs-yes");
    assert.match(hook.approvalHash!, /^[0-9a-f]{64}$/);

    // Refuses implicit enable without exact hash
    assert.throws(() => panel["packdeck.hooks.toggle"]({ id: hook.id, enabled: true }), /hash-bound approval/i);
    assert.throws(() => panel["packdeck.part.allow"]({ id: hook.id, hash: "not-a-hash" }), /64-character SHA-256/i);
    assert.throws(() => panel["packdeck.part.allow"]({ id: hook.id, hash: "0".repeat(64) }), /changed since it was shown/i);

    // Exact hash approves it
    panel["packdeck.part.allow"]({ id: hook.id, hash: hook.approvalHash! });
    const afterAllow = panel["packdeck.hooks.list"]({ sourceKind: "library" })[0];
    assert.equal(afterAllow.approvalStatus, "allowed");
    assert.equal(afterAllow.states[0].status, "allowed");

    // Revoking via toggle off or part.deny removes approval
    panel["packdeck.hooks.toggle"]({ id: hook.id, enabled: false });
    const afterDeny = panel["packdeck.hooks.list"]({ sourceKind: "library" })[0];
    assert.equal(afterDeny.approvalStatus, "needs-yes");

    // Verify packdeck.parts IPC returns the library hook part
    const parts = panel["packdeck.parts"]({});
    assert.ok(parts.some((p: { id?: string }) => p.id === hook.id));

    // Verify CLI hooks list/read/off work end-to-end
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo cli-stop" }] }] } }, null, 2),
    );
    const cliList = spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", "hooks", "list", "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(cliList.status, 0, cliList.stderr);
    const cliHooks = JSON.parse(cliList.stdout) as Array<{ id: string; command?: string }>;
    const stopHook = cliHooks.find((h) => h.command === "echo cli-stop");
    assert.ok(stopHook);

    const cliOff = spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", "hooks", "off", stopHook.id, "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(cliOff.status, 0, cliOff.stderr);
    assert.equal(JSON.parse(cliOff.stdout).hook.stashed, true);

    const cliRead = spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", "hooks", "read", stopHook.id, "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(cliRead.status, 0, cliRead.stderr);
    assert.match(JSON.parse(cliRead.stdout).content, /echo cli-stop/);

    const cliOn = spawnSync(process.execPath, ["--experimental-strip-types", "src/cli.ts", "hooks", "on", stopHook.id, "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(cliOn.status, 0, cliOn.stderr);
    assert.equal(JSON.parse(cliOn.stdout).hook.stashed, undefined);
  } finally {
    cleanup();
  }
});

test("refuses stashing through a symlinked settings file and keeps stash intact on concurrent write conflict", () => {
  const { root, homes, cleanup } = makeTempEnv();
  try {
    const outside = path.join(root, "outside.json");
    fs.writeFileSync(
      outside,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo outside" }] }] } }, null, 2),
    );
    fs.symlinkSync(outside, path.join(homes.codex, "hooks.json"));

    const engine = openTestEngine(homes);
    const linkedHook = engine.hooks({ harness: "codex" })[0];
    assert.ok(linkedHook);
    assert.throws(() => engine.toggleHook(linkedHook.id, false), /link/i);
    assert.equal(loadStashedHooks(homes.packdeck).length, 0);

    // Concurrent edit conflict rolls back disabled-hooks.json
    const claudeFile = path.join(homes.claude, "settings.json");
    fs.writeFileSync(
      claudeFile,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo race" }] }] } }, null, 2),
    );
    const racingEngine = openEngine({
      home: homes.packdeck,
      homes,
      allowRoots: entityAllowRoots(homes),
      registerWithCli: false,
      beforeWrite: (file) => {
        if (file === claudeFile) {
          fs.writeFileSync(claudeFile, JSON.stringify({ concurrentEdit: true }, null, 2));
        }
      },
    });
    const raceHook = racingEngine.hooks({ harness: "claude" })[0];
    assert.throws(() => racingEngine.toggleHook(raceHook.id, false), /changed while Packdeck was reading/i);
    assert.equal(loadStashedHooks(homes.packdeck).length, 0);
    assert.equal(JSON.parse(fs.readFileSync(claudeFile, "utf8")).concurrentEdit, true);
  } finally {
    cleanup();
  }
});
