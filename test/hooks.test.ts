import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { scanRootItems } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { loadStashedHooks, stashInlineHook } from "../src/hooks.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { quarantineEntity } from "../src/quarantine.ts";
import { loadEntityQuarantine } from "../src/store.ts";
import { parseTomlHooks, readTomlTableBooleans } from "../src/toml-edit.ts";
import type { Homes } from "../src/types.ts";
import { installStandIns } from "./agent-env.ts";
import { canLinkFiles } from "./link-swap.ts";
import { plainFolder } from "./scratch-folder.ts";

installStandIns("sh");

function makeTempEnv(): { root: string; homes: Homes; env: NodeJS.ProcessEnv; cleanup: () => void } {
  const root = plainFolder("packdeck-hooks-");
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

test("scans hooks across supported harnesses, policies and library packs, but not loose shared hooks", () => {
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

    fs.writeFileSync(
      path.join(homes.agents!, "hooks.json"),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo shared-agent-hook" }] }] } }, null, 2),
    );
    fs.mkdirSync(path.join(homes.agents!, "hooks"));
    fs.writeFileSync(path.join(homes.agents!, "hooks", "guard.sh"), "#!/bin/sh\nexit 0\n");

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
    ]) {
      assert.ok(roots.has(expected), `expected hooks from rootId=${expected}, got ${[...roots].join(", ")}`);
    }
    assert.ok(!roots.has("agents"));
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
    const grokAuditFile = path.join(homes.grok, "hooks", "audit.json");
    const grokAuditBefore = JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo grok-audit" }] }] },
    }, null, 2);
    fs.writeFileSync(grokAuditFile, grokAuditBefore);
    const grokConfigFile = path.join(homes.grok, "config.toml");
    const grokConfigBefore = '[[hooks.PostToolUse]]\nmatcher = "Write"\nhooks = [{ type = "command", command = "echo grok-post" }]\n';
    fs.writeFileSync(grokConfigFile, grokConfigBefore);
    fs.writeFileSync(
      path.join(homes.grok, "disabled-hooks"),
      "# user comment\nexisting/custom:stop[0].hooks[0]\n",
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

    // 2. Grok own hooks/*.json and config.toml stash cleanly without writing disabled-hooks
    const grokJsonHook = all.find((h) => h.grokHookName === "global/audit:pre_tool_use[0].hooks[0]")!;
    const grokTomlHook = all.find((h) => h.sourceFile === grokConfigFile && h.command === "echo grok-post")!;
    const grokOff = engine.toggleHook(grokJsonHook.id, false);
    assert.equal(grokOff.changed, true);
    assert.equal(grokOff.hook.states[0].status, "stashed");
    engine.toggleHook(grokTomlHook.id, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(grokAuditFile, "utf8")).hooks, {});
    assert.equal(fs.readFileSync(grokConfigFile, "utf8"), "");
    const disabledText = fs.readFileSync(path.join(homes.grok, "disabled-hooks"), "utf8");
    assert.equal(disabledText, "# user comment\nexisting/custom:stop[0].hooks[0]\n");

    // 3. Enforced system and signed user requirements MUST refuse disable
    const sysEnforced = all.find((h) => h.rootId === "grok-system")!;
    const signedEnforced = all.find((h) => h.sourceFile === path.join(homes.grok, "requirements.toml"))!;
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

    // 5. Full restore puts every native and stashed config back cleanly
    engine.restore(true);
    assert.equal(JSON.parse(fs.readFileSync(agyFile, "utf8"))["safety-gate"].enabled, undefined);
    assert.equal(fs.readFileSync(grokAuditFile, "utf8"), grokAuditBefore);
    assert.equal(fs.readFileSync(grokConfigFile, "utf8"), grokConfigBefore);
    const restoredDisabled = fs.readFileSync(path.join(homes.grok, "disabled-hooks"), "utf8");
    assert.equal(restoredDisabled, "# user comment\nexisting/custom:stop[0].hooks[0]\n");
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

test("refuses stashing through a symlinked settings file and keeps stash intact on concurrent write conflict", (t) => {
  const { root, homes, cleanup } = makeTempEnv();
  try {
    if (canLinkFiles(t, root)) {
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
    }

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

test("multi-hook standalone JSON files keep stable IDs across batch toggle and restore without collision", () => {
  const { homes, cleanup } = makeTempEnv();
  try {
    const dir = path.join(homes.copilot!, "hooks");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "multi.json");
    const original = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "echo first" },
              { type: "command", command: "echo second" },
            ],
          },
        ],
      },
    }, null, 2) + "\n";
    fs.writeFileSync(file, original);

    const engine = openTestEngine(homes);
    const initial = engine.hooks({ harness: "copilot" });
    assert.equal(initial.length, 2);
    assert.ok(initial.every((h) => h.storage === "inline-json" && h.states[0].mode === "stash"));

    const batch = engine.toggleHooksMany(initial.map((h) => ({ id: h.id, enabled: false })));
    assert.equal(batch.changed, true);
    assert.equal(batch.hooks.length, 2);
    assert.equal(loadStashedHooks(homes.packdeck).length, 2);
    assert.equal(fs.existsSync(file), true);

    engine.restore(true);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.equal(loadStashedHooks(homes.packdeck).length, 0);
  } finally {
    cleanup();
  }
});

test("TOML multi-line array comments, nested enforced propagation, and nested inline subagent tables parse accurately", () => {
  const { homes, cleanup } = makeTempEnv();
  try {
    const multiCommentToml = [
      "[[hooks.PreToolUse]]",
      'matcher = "Bash"',
      "enforced = true",
      "hooks = [",
      "  # leading comment with [brackets] and , commas",
      '  { type = "command", command = "echo guarded # keep hash" }, # inline comment',
      '  { type = "command", command = "echo second" },',
      "]",
      "",
      "[[hooks.PostToolUse]]",
      'matcher = "Edit"',
      "enforced = true",
      "[[hooks.PostToolUse.hooks]]",
      'type = "command"',
      'command = "echo nested-enforced"',
      "",
    ].join("\n");
    const parsed = parseTomlHooks(multiCommentToml);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].command, "echo guarded # keep hash");
    assert.equal(parsed[0].enforced, true);
    assert.equal(parsed[1].command, "echo second");
    assert.equal(parsed[1].enforced, true);
    assert.equal(parsed[2].command, "echo nested-enforced");
    assert.equal(parsed[2].matcher, "Edit");
    assert.equal(parsed[2].enforced, true);

    // Nested inline subagents = { toggle = { reviewer = false } }
    const nestedToggle = 'subagents = { toggle = { reviewer = false, helper = true } }\n';
    assert.deepEqual(readTomlTableBooleans(nestedToggle, ["subagents", "toggle"]), { reviewer: false, helper: true });

    // Multi-line persona tools array with comments + enforced Grok nested hook in config.toml
    fs.writeFileSync(path.join(homes.grok, "config.toml"), `${nestedToggle}\n${multiCommentToml}`);
    fs.mkdirSync(path.join(homes.grok, "personas"), { recursive: true });
    fs.writeFileSync(
      path.join(homes.grok, "personas", "analyst.toml"),
      'name = "analyst"\ntools = [\n  # allowed tools\n  "Bash",\n  "Read",\n]\n',
    );
    fs.mkdirSync(path.join(homes.grok, "agents"), { recursive: true });
    fs.writeFileSync(path.join(homes.grok, "agents", "reviewer.md"), "---\nname: reviewer\n---\nReview\n");

    const engine = openTestEngine(homes);
    const grokHooks = engine.hooks({ harness: "grok" });
    assert.equal(grokHooks.length, 3);
    for (const h of grokHooks) {
      assert.equal(h.enforced, true);
      assert.throws(() => engine.toggleHook(h.id, false), /enforced|cannot be disabled/i);
    }
    const analyst = engine.agents({ harness: "grok" }).find((a) => a.name === "analyst")!;
    assert.deepEqual(analyst.tools, ["Bash", "Read"]);
    const reviewer = engine.agents({ harness: "grok" }).find((a) => a.name === "reviewer")!;
    assert.equal(reviewer.states[0].status, "off-external");
  } finally {
    cleanup();
  }
});

test("JSONC preserves comma-brace sequences inside strings and refuses destructive comment rewriting", () => {
  const { homes, cleanup } = makeTempEnv();
  try {
    const ocFile = path.join(homes.opencode!, "opencode.jsonc");
    const jsoncText = [
      "{",
      "  // User comment that must not be stripped",
      '  "hooks": {',
      '    "PreToolUse": [',
      '      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo \\"a, } b, ]\\"" }] },',
      "    ],",
      "  },",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(ocFile, jsoncText);

    const engine = openTestEngine(homes);
    const ocHooks = engine.hooks({ harness: "opencode" });
    assert.equal(ocHooks.length, 1);
    assert.equal(ocHooks[0].command, 'echo "a, } b, ]"');
    assert.equal(ocHooks[0].states[0].mode, "read-only");
    assert.equal(ocHooks[0].states[0].canToggle, false);
    assert.throws(() => engine.toggleHook(ocHooks[0].id, false), /cannot be toggled|JSONC|comments/i);
    assert.equal(fs.readFileSync(ocFile, "utf8"), jsoncText);

    // Adding a comment while a hook is stashed refuses unstash rather than deleting comments
    const claudeFile = path.join(homes.claude, "settings.json");
    fs.writeFileSync(
      claudeFile,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo temp" }] }] } }, null, 2) + "\n",
    );
    const stopHook = engine.hooks({ harness: "claude" })[0];
    engine.toggleHook(stopHook.id, false);
    const commented = "// user added comment\n{\n}\n";
    fs.writeFileSync(claudeFile, commented);
    assert.throws(() => engine.toggleHook(stopHook.id, true), /JSONC comments/i);
    assert.equal(fs.readFileSync(claudeFile, "utf8"), commented);
  } finally {
    cleanup();
  }
});

test("multi-harness hooks retain all harnesses when stashed or quarantined and duplicate inline hooks stay visible", () => {
  const { homes, cleanup } = makeTempEnv();
  try {
    // Shared Claude + Grok inline hooks with two identical duplicates
    const claudeFile = path.join(homes.claude, "settings.json");
    const claudeOriginal = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "echo dup-json" },
              { type: "command", command: "echo dup-json" },
            ],
          },
        ],
      },
    }, null, 2) + "\n";
    fs.writeFileSync(claudeFile, claudeOriginal);

    // Duplicate identical inline TOML hooks in Kimi
    const kimiFile = path.join(homes.kimi!, "config.toml");
    const kimiOriginal = [
      'model = "kimi-k2"',
      "",
      "[[hooks]]",
      'event = "PreToolUse"',
      'matcher = "Shell"',
      'command = "echo dup-toml"',
      "",
      "[[hooks]]",
      'event = "PreToolUse"',
      'matcher = "Shell"',
      'command = "echo dup-toml"',
      "",
    ].join("\n");
    fs.writeFileSync(kimiFile, kimiOriginal);

    fs.mkdirSync(path.join(homes.cursor!, "hooks"), { recursive: true });
    const sharedScript = path.join(homes.cursor!, "hooks", "shared-guard.sh");
    fs.writeFileSync(sharedScript, "#!/bin/sh\necho shared\n");

    const engine = openTestEngine(homes);
    const claudeHooks = engine.hooks({ harness: "claude" }).filter((h) => h.sourceFile === claudeFile);
    assert.equal(claudeHooks.length, 2);
    assert.notEqual(claudeHooks[0].id, claudeHooks[1].id);
    assert.ok(claudeHooks[0].harnesses.includes("grok"));

    // Stash first Claude duplicate -> BOTH remain visible (1 active + 1 stashed) and Grok filter still sees stashed one
    engine.toggleHook(claudeHooks[0].id, false);
    const afterOne = engine.hooks({ harness: "grok" }).filter((h) => h.sourceFile === claudeFile);
    assert.equal(afterOne.length, 2);
    assert.equal(afterOne.filter((h) => h.stashed).length, 1);
    assert.equal(afterOne.filter((h) => !h.stashed).length, 1);

    // Re-enable via --harness grok succeeds
    const reenabled = engine.toggleHook(claudeHooks[0].id, true, "grok");
    assert.equal(reenabled.changed, true);

    // Duplicate TOML hooks: stash both, inject top-level hand-edit, unstash both -> BOTH return
    const kimiHooks = engine.hooks({ harness: "kimi" }).filter((h) => h.sourceFile === kimiFile);
    assert.equal(kimiHooks.length, 2);
    engine.toggleHook(kimiHooks[0].id, false);
    const kimiAfterOne = engine.hooks({ harness: "kimi" }).filter((h) => h.sourceFile === kimiFile);
    assert.equal(kimiAfterOne.length, 2);
    engine.toggleHook(kimiAfterOne.find((h) => !h.stashed)!.id, false);
    fs.writeFileSync(kimiFile, `user_note = "keep"\n${fs.readFileSync(kimiFile, "utf8")}`);
    for (const stashed of engine.hooks({ harness: "kimi" }).filter((h) => h.stashed)) {
      engine.toggleHook(stashed.id, true);
    }
    const kimiFinal = fs.readFileSync(kimiFile, "utf8");
    assert.equal(parseTomlHooks(kimiFinal).length, 2);
    assert.ok(kimiFinal.includes('user_note = "keep"'));

    // Shared quarantined script retains multiple harnesses across filters and restore reloads
    const sharedHook = engine.hooks().find((h) => h.sourceFile === sharedScript)!;
    assert.deepEqual(sharedHook.harnesses, ["cursor", "grok"]);
    engine.toggleHook(sharedHook.id, false);
    const quarantinedForGrok = engine.hooks({ harness: "grok" }).find((h) => h.id === sharedHook.id);
    assert.equal(quarantinedForGrok?.quarantined, true);
    const notices = engine.restore(true);
    assert.equal(fs.readFileSync(sharedScript, "utf8"), "#!/bin/sh\necho shared\n");
    assert.ok(notices.includes("Grok Build terminal: start a new session"));
    assert.ok(notices.includes("Grok Build desktop: start a new session"));
  } finally {
    cleanup();
  }
});

test("restoring legacy shared hooks reports restored files, not active switches or saved backups", () => {
  const { homes, cleanup } = makeTempEnv();
  try {
    const engine = openTestEngine(homes);
    const settings = path.join(homes.claude, "settings.json");
    const json = path.join(homes.agents!, "hooks.json");
    const privateText = "private-hook-text";
    const control = "\u001b";
    const bidi = "\u202e";
    const scriptName = `guard${bidi}.sh`;
    const script = path.join(homes.agents!, "hooks", scriptName);
    const content = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `echo ${privateText}${control}[31m` }] }] } }, null, 2) + "\n";
    const scriptContent = "#!/bin/sh\nexit 0\n";
    const inlineId = "agents:json:Stop:0:0";
    const scriptId = `agents:file:hooks/${scriptName}`;
    const label = (text: string) => JSON.stringify(text).replaceAll(bidi, "\\u202e");
    const allowRoots = entityAllowRoots(homes);
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(settings, content);
    const hook = engine.hooks({ harness: "claude" }).find(({ sourceFile }) => sourceFile === settings)!;
    fs.rmSync(settings);

    for (const route of ["single", "panel batch", "named batch"]) {
      fs.writeFileSync(json, content);
      fs.writeFileSync(script, scriptContent);
      stashInlineHook(homes.packdeck, { ...hook, id: inlineId, rootId: "agents", sourceFile: json }, allowRoots);
      quarantineEntity(homes.packdeck, {
        entityKind: "hook", id: scriptId, rootId: "agents", packId: "installed:agents",
        relativePath: `hooks/${scriptName}`, name: scriptName, targetPath: script, harness: "claude", harnesses: ["claude", "grok"],
      }, allowRoots);
      const ids = [inlineId, scriptId];
      const previousCount = engine.switchReceipts().receipts.length;
      const results = route === "single" ? ids.map((id) => engine.toggleHook(id, true))
        : route === "panel batch" ? [engine.toggleHooksMany(ids.map((id) => ({ id, enabled: true })))]
        : [engine.switchNamedHooks(ids, true)];
      for (const result of results) {
        assert.equal(result.changed, true, route);
        assert.ok(result.effects.every((line) => !line.startsWith("Claude Code:") && !line.startsWith("Grok Build terminal:")), route);
        if ("undoKeys" in result) assert.deepEqual(result.undoKeys, {}, "no switch is left to put it back with");
        if ("hook" in result) {
          assert.deepEqual([result.hook.stashed, result.hook.quarantined, result.hook.harnesses, result.hook.states], [undefined, undefined, [], []], route);
        } else {
          assert.ok(result.hooks.every(({ id }) => !ids.includes(id)), route);
        }
      }
      const notices = results.flatMap((result) => result.notices);
      const { receipts } = engine.switchReceipts();
      assert.equal(receipts.length, previousCount + results.length, `fresh receipts: ${route}`);
      const fresh = receipts.slice(0, results.length);
      const summaries = fresh.flatMap(({ summary }) => summary);
      for (const line of [...notices, ...summaries, ...fresh.map(({ action }) => action)]) {
        assert.ok(![privateText, control, bidi].some((text) => line.includes(text)), `private or invisible text in ${route}`);
      }
      for (const [id, file] of [[inlineId, json], [scriptId, script]]) {
        const notice = notices.find((line) => line.startsWith(`Restored hook ${label(id)} to ${label(file)}.`));
        assert.ok(notice, route);
        assert.ok(summaries.includes(notice), route);
      }
      for (const { recovery } of fresh) assert.match(recovery, /restored shared hook is no longer listed/i, route);
      assert.equal(fs.readFileSync(json, "utf8"), content, route);
      assert.equal(fs.readFileSync(script, "utf8"), scriptContent, route);
      assert.deepEqual(loadStashedHooks(homes.packdeck), [], route);
      assert.deepEqual(loadEntityQuarantine(homes.packdeck), [], route);
      assert.ok(engine.hooks().every(({ id }) => !ids.includes(id)), route);
    }
  } finally {
    cleanup();
  }
});

test("library hook disable revokes changed and refused-with-approval hooks and error cites packdeck parts allow", () => {
  const { root, homes, cleanup } = makeTempEnv();
  try {
    const packDir = createLibraryHookPack(root);
    const engine = openTestEngine(homes);
    const pack = engine.add(packDir, []);

    const hook = engine.hooks({ sourceKind: "library" })[0];
    assert.throws(() => engine.toggleHook(hook.id, true), /packdeck parts allow /);

    // Approve, then mutate script so hook becomes "changed" -> toggleHook(id, false) MUST revoke it
    engine.allowPart(hook.id, hook.approvalHash!);
    const scriptFile = path.join(homes.packdeck, "library", pack.id, "files", "hooks", "audit.sh");
    fs.writeFileSync(scriptFile, "#!/bin/sh\necho mutated\n");
    const changed = engine.hooks({ sourceKind: "library" })[0];
    assert.equal(changed.approvalStatus, "changed");
    const revokedChanged = engine.toggleHook(changed.id, false);
    assert.equal(revokedChanged.changed, true);
    assert.equal(loadApprovals(homes.packdeck).length, 0);

    // Re-approve current hash, then change script shebang to a refused runner (npx) keeping same hook id -> toggleHook(id, false) MUST still revoke
    const freshHash = engine.hooks({ sourceKind: "library" })[0].approvalHash!;
    engine.allowPart(hook.id, freshHash);
    fs.writeFileSync(scriptFile, "#!/usr/bin/env npx\necho bad\n");
    const refused = engine.hooks({ sourceKind: "library" })[0];
    assert.equal(refused.id, hook.id);
    assert.equal(refused.approvalStatus, "refused");
    assert.throws(() => engine.toggleHook(refused.id, true), /cannot be switched on/i);
    const revokedRefused = engine.toggleHook(refused.id, false);
    assert.equal(revokedRefused.changed, true);
    assert.equal(loadApprovals(homes.packdeck).length, 0);
  } finally {
    cleanup();
  }
});

test("native toggle scan/edit parity for Grok stem exclusions, Pi folder exclusions, omitted Homes.pi, quarantined symlinks, and dedupe edge cases", (t) => {
  const { root, homes, cleanup } = makeTempEnv();
  try {
    const links = canLinkFiles(t, root);
    // 1. Grok stem-disabled hook scans read-only; multiline TOML string does not trigger allow_managed_hooks_only
    fs.mkdirSync(path.join(homes.grok, "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(homes.grok, "hooks", "stem.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: "" },
                { type: "command", command: "echo active-after-empty" },
              ],
            },
          ],
        },
      }),
    );
    fs.writeFileSync(path.join(homes.grok, "disabled-hooks"), "global/stem\n");
    fs.writeFileSync(
      path.join(homes.grok, "managed_config.toml"),
      'note = """\nallow_managed_hooks_only = true\n"""\n',
    );
    fs.writeFileSync(
      path.join(homes.grok, "config.toml"),
      '[[hooks.Stop]]\nmatcher = "*"\nhooks = [{ type = "command", command = "echo not-suppressed" }]\n',
    );

    // 2. Pi folder-level exclusion (-extensions/pkg-ext) toggles back on cleanly, even when Homes.pi is omitted
    const pkgExtDir = path.join(homes.pi!, "extensions", "pkg-ext");
    fs.mkdirSync(pkgExtDir, { recursive: true });
    fs.writeFileSync(path.join(pkgExtDir, "index.ts"), "export default function () {}\n");
    fs.writeFileSync(path.join(homes.pi!, "settings.json"), JSON.stringify({ extensions: ["-extensions/pkg-ext"] }, null, 2));

    // 3. Antigravity named group "hooks" with enabled: false plus sibling group
    fs.writeFileSync(
      path.join(homes.gemini, "hooks.json"),
      JSON.stringify({
        hooks: { enabled: false, PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo disabled-hooks-group" }] }] },
        activeGroup: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo active-sibling" }] }] },
      }, null, 2),
    );

    // 4. Quarantined in-root symlinked hook vs out-of-root symlinked hook
    const inRootTarget = path.join(homes.codex, "target-script.sh");
    fs.writeFileSync(inRootTarget, "#!/bin/sh\necho in-root-target\n");
    const outRootTarget = path.join(root, "outside-target.sh");
    fs.writeFileSync(outRootTarget, "#!/bin/sh\necho outside-secret\n");
    fs.mkdirSync(path.join(homes.codex, "hooks"), { recursive: true });
    if (links) {
      fs.symlinkSync(inRootTarget, path.join(homes.codex, "hooks", "in-root-link.sh"));
      fs.symlinkSync(outRootTarget, path.join(homes.codex, "hooks", "out-root-link.sh"));
    }

    // Create engine with Homes.pi intentionally omitted (relies on userHome/.pi/agent via resolveHarnessHomes)
    const homesWithoutPi: Homes = { ...homes };
    delete homesWithoutPi.pi;
    const engine = openEngine({
      home: homes.packdeck,
      homes: homesWithoutPi,
      allowRoots: [...new Set([...entityAllowRoots(homesWithoutPi), ...homesWithoutPi.skillRoots.map((r) => r.path)])],
      registerWithCli: false,
    });

    const all = engine.hooks();
    const stemHook = all.find((h) => h.grokHookName === "global/stem:pre_tool_use[0].hooks[1]")!;
    assert.ok(stemHook);
    // File-level global/stem does not disable hooks in Grok Build 2.0.15, so stemHook stays on and toggleable.
    assert.equal(stemHook.states[0].status, "on");
    assert.equal(stemHook.states[0].canToggle, true);
    assert.equal(stemHook.states[0].mode, "stash");

    // Canonical snake_case entry in disabled-hooks marks hooks[1] off-external and omits it from dedupe,
    // while an entry at index 0 (the empty command) leaves hooks[1] active in both hooks() and dedupe.
    fs.writeFileSync(path.join(homes.grok, "disabled-hooks"), "global/stem:pre_tool_use[0].hooks[1]\n");
    const extOff = engine.hooks().find((h) => h.id === stemHook.id)!;
    assert.equal(extOff.states[0].status, "off-external");
    assert.equal(extOff.states[0].mode, "disabled-hooks");
    assert.equal(extOff.states[0].canToggle, true);
    assert.ok(!scanRootItems(homesWithoutPi, homes.packdeck, "smart-omission").items.some((i) => i.kind === "hook" && i.root === "grok" && i.name.includes("active-after-empty")));

    // Multiline string in managed_config.toml did NOT suppress user config.toml hook
    const userStop = all.find((h) => h.command === "echo not-suppressed")!;
    assert.equal(userStop.states[0].status, "on");
    assert.equal(userStop.states[0].canToggle, true);

    // Dedupe: empty command did NOT shift disabled-hooks index; Antigravity "hooks" group with enabled:false ignored while sibling kept
    fs.writeFileSync(path.join(homes.grok, "disabled-hooks"), "global/stem:pre_tool_use[0].hooks[0]\n");
    const rootScan = scanRootItems(homesWithoutPi, homes.packdeck, "smart-omission");
    assert.ok(rootScan.items.some((i) => i.kind === "hook" && i.root === "grok" && i.name.includes("active-after-empty")));
    assert.ok(rootScan.items.some((i) => i.kind === "hook" && i.root === "gemini" && i.name.includes("active-sibling")));
    assert.ok(!rootScan.items.some((i) => i.kind === "hook" && i.root === "gemini" && i.name.includes("disabled-hooks-group")));

    // Pi folder exclusion toggles back on cleanly with Homes.pi omitted
    const piExt = all.find((h) => h.id === "pi:ext:pkg-ext/index.ts")!;
    assert.equal(piExt.states[0].status, "off-external");
    const piOn = engine.toggleHook(piExt.id, true);
    assert.equal(piOn.changed, true);
    assert.equal(piOn.hook.states[0].status, "on");

    // Quarantined symlink read: succeeds inside allowRoots, refuses outside allowRoots
    if (links) {
      const inLink = all.find((h) => h.id === "codex:file:hooks/in-root-link.sh")!;
      const outLink = all.find((h) => h.id === "codex:file:hooks/out-root-link.sh")!;
      engine.toggleHook(inLink.id, false);
      engine.toggleHook(outLink.id, false);
      assert.match(engine.readHook(inLink.id).content, /in-root-target/);
      assert.throws(() => engine.readHook(outLink.id), /outside allowed folders/i);
    }
  } finally {
    cleanup();
  }
});

test("PACK-520: reading a hook returns its script when the command names the interpreter's Windows program file", () => {
  const { homes, cleanup } = makeTempEnv();
  try {
    const script = path.join(homes.claude, "hooks", "guard.mjs");
    const source = 'import fs from "node:fs";\nprocess.exit(JSON.parse(fs.readFileSync(0, "utf8")).tool_input.command === "git push --force" ? 2 : 0);\n';
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, source);
    // Forward slashes, which Windows also reads, let Linux and macOS split off the file name too.
    const commands = ['"C:/Program Files/nodejs/node.exe"', "node.exe"].map((program) => `${program} ${JSON.stringify(script)}`);
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: commands.map((command) => ({ type: "command", command })) }] } }),
    );

    const engine = openTestEngine(homes);
    for (const command of commands) {
      const read = engine.readHook(engine.hooks().find((hook) => hook.command === command)!.id);
      assert.equal(read.scriptPath, fs.realpathSync(script), command);
      assert.equal(read.scriptContent, source, command);
    }
  } finally {
    cleanup();
  }
});
