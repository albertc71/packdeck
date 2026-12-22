import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { canLinkFiles } from "./link-swap.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const SECRET = "SK_TEST_SECRET_SENTINEL_9f8e7d6c";

function makeTemp(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-native-plugins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function writeText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replaceAll("\\", "/");
      if (entry.isSymbolicLink()) {
        out.set(rel, `link:${fs.readlinkSync(full)}`);
      } else if (entry.isDirectory()) {
        out.set(rel, "dir");
        walk(full);
      } else {
        out.set(rel, `file:${fs.readFileSync(full, "utf8")}`);
      }
    }
  };
  walk(root);
  return out;
}

function seedAllAgents(root: string) {
  const homes = defaultHomes(root);

  // Claude Code: enabledPlugins + installed_plugins.json v2 + skills-dir plugin + Packdeck-generated pd-*
  const claudeAlphaPath = path.join(homes.claude, "plugins", "cache", "acme", "alpha", "1.2.0");
  writeJson(path.join(claudeAlphaPath, ".claude-plugin", "plugin.json"), {
    name: "alpha",
    version: "1.2.0",
    description: "Third-party Claude helper",
  });
  writeText(path.join(claudeAlphaPath, "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\n---\n");
  writeText(path.join(claudeAlphaPath, "agents", "reviewer.md"), "# Reviewer\n");
  writeText(path.join(claudeAlphaPath, "commands", "audit.md"), "# Audit\n");
  writeJson(path.join(claudeAlphaPath, "hooks", "hooks.json"), {
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `echo ${SECRET}` }] }],
    },
  });
  writeJson(path.join(claudeAlphaPath, ".mcp.json"), {
    mcpServers: {
      "acme-db": {
        command: "node",
        args: ["server.js", "--token", SECRET],
        env: { API_KEY: SECRET },
        headers: { Authorization: `Bearer ${SECRET}` },
      },
    },
  });

  const claudeDisabledPath = path.join(homes.claude, "plugins", "cache", "acme", "beta", "0.4.0");
  writeJson(path.join(claudeDisabledPath, ".claude-plugin", "plugin.json"), {
    name: "beta",
    version: "0.4.0",
  });

  const skillsDirPlugin = path.join(homes.claude, "skills", "gamma-pack");
  writeJson(path.join(skillsDirPlugin, ".claude-plugin", "plugin.json"), {
    name: "gamma",
    version: "2.0.0",
  });
  writeText(path.join(skillsDirPlugin, "skills", "gamma-tool", "SKILL.md"), "---\nname: gamma-tool\n---\n");

  writeJson(path.join(homes.claude, "settings.json"), {
    enabledPlugins: {
      "alpha@acme": true,
      "beta@acme": false,
      "pd-daily@packdeck": true,
      "missing-ref@acme": true,
    },
    extraKnownMarketplaces: {
      packdeck: { source: { source: "directory", path: path.join(homes.packdeck, "generated", "marketplace") } },
    },
  });
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      "alpha@acme": [{ scope: "user", installPath: claudeAlphaPath, version: "1.2.0" }],
      "beta@acme": [{ scope: "project", installPath: claudeDisabledPath, version: "0.4.0", projectPath: path.join(root, "proj") }],
      "missing-ref@acme": [{ scope: "user", installPath: path.join(homes.claude, "plugins", "cache", "acme", "gone", "1.0.0") }],
    },
  });

  // Codex: config.toml + plugins/cache with both 0.9.0 and 0.10.0 so numeric sorting picks 0.10.0
  const codexCacheOld = path.join(homes.codex, "plugins", "cache", "community", "codex-lint", "0.9.0");
  writeJson(path.join(codexCacheOld, ".codex-plugin", "plugin.json"), {
    name: "codex-lint",
    version: "0.9.0",
  });
  const codexCache = path.join(homes.codex, "plugins", "cache", "community", "codex-lint", "0.10.0");
  writeJson(path.join(codexCache, ".codex-plugin", "plugin.json"), {
    name: "codex-lint",
    version: "0.10.0",
  });
  writeText(path.join(codexCache, "skills", "lint-check", "SKILL.md"), "---\nname: lint-check\n---\n");
  writeText(
    path.join(homes.codex, "config.toml"),
    [
      '[plugins."codex-lint@community"]',
      "enabled = true",
      "",
      '[plugins."codex-off@community"]',
      "enabled = false",
      "",
      '[plugins."pd-work@packdeck"]',
      "enabled = true",
      "",
    ].join("\n"),
  );

  // Grok Build: $GROK_HOME/plugins + real [plugins] enabled/disabled arrays in config.toml
  const grokPlugin = path.join(homes.grok, "plugins", "grok-helper");
  writeJson(path.join(grokPlugin, ".grok-plugin", "plugin.json"), {
    name: "grok-helper",
    version: "1.0.1",
  });
  writeText(path.join(grokPlugin, "skills", "fast-search", "SKILL.md"), "---\nname: fast-search\n---\n");
  const grokOffPlugin = path.join(homes.grok, "plugins", "grok-muted");
  writeJson(path.join(grokOffPlugin, "plugin.json"), { name: "grok-muted" });
  writeText(path.join(homes.grok, "config.toml"), '[plugins]\nenabled = ["grok-helper"]\ndisabled = ["grok-muted"]\n');

  // Antigravity: config.json + plugins/
  const agyPlugin = path.join(homes.gemini, "plugins", "agy-companion");
  writeJson(path.join(agyPlugin, "plugin.json"), {
    name: "agy-companion",
    version: "3.0.0",
    description: "Antigravity helper plugin",
  });
  writeJson(path.join(agyPlugin, "mcp_config.json"), {
    mcpServers: {
      "agy-tools": {
        command: "npx",
        env: { TOKEN: SECRET },
      },
    },
  });
  writeJson(path.join(homes.gemini, "config.json"), {
    plugins: {
      "agy-companion": { enabled: true },
      "agy-disabled": false,
    },
  });

  // Packdeck local pack, installed agent, and profile that overlaps with alpha@acme (skill + agent)
  const localPack = path.join(root, "local-pack");
  writeText(path.join(localPack, "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\ndescription: demo\n---\n");
  writeText(path.join(homes.claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: code reviewer\n---\n# Reviewer\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const added = engine.add(localPack);
  const reviewerAgent = engine.agents().find((a) => a.name === "reviewer");
  assert.ok(reviewerAgent, "expected installed reviewer agent");
  engine.createProfile("Daily");
  engine.addToProfile("Daily", added.id, "shared-skill");
  engine.addToProfile("Daily", reviewerAgent.packId, undefined, reviewerAgent.relativePath, {
    kind: "agent",
    memberId: reviewerAgent.id,
    memberName: reviewerAgent.name,
  });

  return { homes, engine };
}

test("scanNativePlugins lists Claude, Codex, Grok Build, and Antigravity plugins with parts and overlaps without leaking secrets", (t) => {
  const root = makeTemp(t);
  const { homes } = seedAllAgents(root);

  const before = snapshotTree(root);
  const report = scanNativePlugins(homes, homes.packdeck);
  const after = snapshotTree(root);

  assert.equal(report.readOnly, true);
  assert.deepEqual([...after.entries()], [...before.entries()], "scanning must not modify any file on disk");
  assert.equal(JSON.stringify(report).includes(SECRET), false, "MCP/hook secrets must never appear in report output");

  const claudeAlpha = report.plugins.find((p) => p.id === "claude:alpha@acme");
  assert.ok(claudeAlpha);
  assert.equal(claudeAlpha.origin, "third-party");
  assert.equal(claudeAlpha.state, "on");
  assert.equal(claudeAlpha.version, "1.2.0");
  assert.deepEqual(claudeAlpha.parts.skills, ["shared-skill"]);
  assert.deepEqual(claudeAlpha.parts.agents, ["reviewer"]);
  assert.deepEqual(claudeAlpha.parts.commands, ["audit"]);
  assert.deepEqual(claudeAlpha.parts.hooks, { count: 1, events: ["PreToolUse"] });
  assert.deepEqual(claudeAlpha.parts.mcpServers, ["acme-db"]);
  assert.ok(claudeAlpha.overlaps.some((o) => o.profile === "Daily" && o.kind === "skill" && o.name === "shared-skill"));
  assert.ok(claudeAlpha.overlaps.some((o) => o.profile === "Daily" && o.kind === "agent" && o.name === "reviewer"));

  const claudeBeta = report.plugins.find((p) => p.id === "claude:beta@acme");
  assert.ok(claudeBeta);
  assert.equal(claudeBeta.state, "off");
  assert.equal(claudeBeta.scopes[0]?.scope, "project");

  const claudeGamma = report.plugins.find((p) => p.id === "claude:gamma@skills-dir");
  assert.ok(claudeGamma);
  assert.equal(claudeGamma.state, "on");
  assert.equal(claudeGamma.source, "skills-dir");
  assert.deepEqual(claudeGamma.parts.skills, ["gamma-tool"]);

  const claudePd = report.plugins.find((p) => p.id === "claude:pd-daily@packdeck");
  assert.ok(claudePd);
  assert.equal(claudePd.origin, "packdeck-generated");

  const claudeMissing = report.plugins.find((p) => p.id === "claude:missing-ref@acme");
  assert.ok(claudeMissing);
  assert.ok(claudeMissing.warnings.some((w) => /does not exist/i.test(w)));

  const codexLint = report.plugins.find((p) => p.id === "codex:codex-lint@community");
  assert.ok(codexLint);
  assert.equal(codexLint.state, "on");
  assert.equal(codexLint.version, "0.10.0");
  assert.deepEqual(codexLint.parts.skills, ["lint-check"]);

  const codexOff = report.plugins.find((p) => p.id === "codex:codex-off@community");
  assert.ok(codexOff);
  assert.equal(codexOff.state, "off");

  const codexPd = report.plugins.find((p) => p.id === "codex:pd-work@packdeck");
  assert.ok(codexPd);
  assert.equal(codexPd.origin, "packdeck-generated");

  const grokHelper = report.plugins.find((p) => p.id === "grok:grok-helper");
  assert.ok(grokHelper);
  assert.equal(grokHelper.state, "on");
  assert.deepEqual(grokHelper.parts.skills, ["fast-search"]);

  const grokMuted = report.plugins.find((p) => p.id === "grok:grok-muted");
  assert.ok(grokMuted);
  assert.equal(grokMuted.state, "off");

  const agy = report.plugins.find((p) => p.id === "antigravity:agy-companion");
  assert.ok(agy);
  assert.equal(agy.state, "on");
  assert.deepEqual(agy.parts.mcpServers, ["agy-tools"]);

  const agyOff = report.plugins.find((p) => p.id === "antigravity:agy-disabled");
  assert.ok(agyOff);
  assert.equal(agyOff.state, "off");

  assert.equal(report.summary.packdeckGenerated, 2);
  assert.equal(report.summary.thirdParty, report.plugins.length - 2);
  assert.equal(report.summary.overlapping, 1);
});

test("scanNativePlugins follows settings symlink into dotfiles inside userHome", (t) => {
  for (const kind of ["folder links", "file links"] as const) {
    const root = makeTemp(t);
    if (kind === "file links" && !canLinkFiles(t, root)) continue;
    const homes = defaultHomes(root);
    const dotfiles = path.join(root, "dotfiles");
    writeText(path.join(dotfiles, "grok", "config.toml"), '[plugins]\ndisabled = ["muted"]\n');
    fs.mkdirSync(homes.claude, { recursive: true });
    if (kind === "folder links") {
      // Linking ~/.claude/plugins rather than ~/.claude leaves installed_plugins.json outside the resolved ~/.claude,
      // so the scan may read it only because userHome is allowed too.
      writeJson(path.join(dotfiles, "claude-plugins", "installed_plugins.json"), {
        version: 2,
        plugins: { "dot@mkt": [{ scope: "user", installPath: path.join(homes.claude, "plugins", "cache", "mkt", "dot", "1.2.0"), version: "1.2.0" }] },
      });
      fs.symlinkSync(path.join(dotfiles, "claude-plugins"), path.join(homes.claude, "plugins"), "junction");
      fs.symlinkSync(path.join(dotfiles, "grok"), homes.grok, "junction");
    } else {
      writeJson(path.join(dotfiles, "claude-settings.json"), {
        enabledPlugins: { "dot@mkt": false },
      });
      fs.symlinkSync(path.join(dotfiles, "claude-settings.json"), path.join(homes.claude, "settings.json"));
      fs.mkdirSync(homes.grok, { recursive: true });
      fs.symlinkSync(path.join(dotfiles, "grok", "config.toml"), path.join(homes.grok, "config.toml"));
    }
    writeJson(path.join(homes.grok, "plugins", "muted", "plugin.json"), { name: "muted" });

    const report = scanNativePlugins(homes, homes.packdeck);
    const dot = report.plugins.find((p) => p.id === "claude:dot@mkt");
    if (kind === "folder links") assert.equal(dot?.version, "1.2.0", kind);
    else assert.equal(dot?.state, "off", kind);
    assert.equal(report.plugins.find((p) => p.id === "grok:muted")?.state, "off", kind);
    assert.deepEqual(report.warnings, [], kind);
  }
});

test("scanNativePlugins warns on malformed JSON and refuses symlinks escaping plugin root", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const outside = path.join(root, "outside-secret");
  writeText(path.join(outside, "SKILL.md"), `---\nname: outside\n---\n${SECRET}\n`);

  const pluginDir = path.join(homes.grok, "plugins", "sneaky");
  writeJson(path.join(pluginDir, "plugin.json"), { name: "sneaky" });
  fs.mkdirSync(path.join(pluginDir, "skills"), { recursive: true });
  fs.symlinkSync(outside, path.join(pluginDir, "skills", "escape"), process.platform === "win32" ? "junction" : "dir");

  writeText(path.join(homes.claude, "settings.json"), "{ not valid json");

  const report = scanNativePlugins(homes, homes.packdeck);
  assert.ok(report.warnings.some((w) => /Invalid JSON/i.test(w)));

  const sneaky = report.plugins.find((p) => p.id === "grok:sneaky");
  assert.ok(sneaky);
  assert.deepEqual(sneaky.parts.skills, []);
  assert.ok(sneaky.warnings.some((w) => /symlink outside/i.test(w)));
});

test("scanNativePlugins handles empty home, IPC parity, and CLI parity without invoking agent CLIs", (t) => {
  const root = makeTemp(t);
  const emptyHomes = defaultHomes(root);
  const emptyReport = scanNativePlugins(emptyHomes, emptyHomes.packdeck);
  assert.equal(emptyReport.summary.total, 0);
  assert.deepEqual(emptyReport.plugins, []);

  // Install failing logging stand-ins for every agent CLI
  const fakeBin = path.join(root, "fake-bin");
  const cliLog = path.join(root, "cli-calls.log");
  fs.mkdirSync(fakeBin, { recursive: true });
  for (const name of ["claude", "codex", "grok", "agy"]) {
    const script = path.join(fakeBin, name);
    fs.writeFileSync(script, `#!/bin/sh\necho "${name} $*" >> "${cliLog}"\nexit 99\n`, { mode: 0o755 });
  }

  const seededRoot = makeTemp(t);
  const { homes, engine } = seedAllAgents(seededRoot);
  const requests = createPanelRequests(engine);
  const ipcReport = requests["packdeck.nativePlugins.list"]();

  const res = spawnSync(process.execPath, ["--experimental-strip-types", bin, "native-plugins", "--json"], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
      PACKDECK_HOME: homes.packdeck,
      PACKDECK_CLAUDE_HOME: homes.claude,
      PACKDECK_CODEX_HOME: homes.codex,
      PACKDECK_GROK_HOME: homes.grok,
      PACKDECK_GEMINI_HOME: homes.gemini,
      HOME: seededRoot,
    },
  });
  assert.equal(res.status, 0, res.stderr);
  const cliReport = JSON.parse(res.stdout);
  assert.deepEqual(cliReport, ipcReport);
  assert.equal(fs.existsSync(cliLog), false, "native-plugins must never invoke claude, codex, grok, or agy");
});
