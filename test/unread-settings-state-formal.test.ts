import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { agentName } from "../src/harness-registry.ts";
import { scanNativePlugins, type NativePluginReport } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { contents } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const GROK_LABEL = agentName("grok");

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function makePlugin(dir: string, manifest: Record<string, unknown>, skill: string, manifestDir = ".claude-plugin"): void {
  const file = manifestDir ? path.join(dir, manifestDir, "plugin.json") : path.join(dir, "plugin.json");
  write(file, JSON.stringify(manifest) + "\n");
  write(path.join(dir, "skills", skill, "SKILL.md"), `---\nname: ${skill}\n---\n`);
}

function seedInstalledPlugins(home: string) {
  const homes = defaultHomes(home);
  const claudeDefaultOff = path.join(homes.claude, "plugins", "cache", "team", "default-off", "1.0.0");
  makePlugin(claudeDefaultOff, { name: "default-off", version: "1.0.0", defaultEnabled: false }, "opt-in", ".claude-plugin");

  const claudeNormal = path.join(homes.claude, "plugins", "cache", "team", "review-tools", "1.0.0");
  makePlugin(claudeNormal, { name: "review-tools", version: "1.0.0" }, "tidy", ".claude-plugin");

  const claudeSkillsDir = path.join(homes.claude, "skills", "gamma-pack");
  makePlugin(claudeSkillsDir, { name: "gamma-pack", version: "2.0.0" }, "gamma-skill", ".claude-plugin");

  write(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
    version: 2,
    plugins: {
      "default-off@team": [{ scope: "user", installPath: claudeDefaultOff, version: "1.0.0" }],
      "review-tools@team": [{ scope: "user", installPath: claudeNormal, version: "1.0.0" }],
    },
  }) + "\n");

  const codexCached = path.join(homes.codex, "plugins", "cache", "community", "codex-lint", "1.0.0");
  makePlugin(codexCached, { name: "codex-lint", version: "1.0.0" }, "lint-check", ".codex-plugin");

  const grokInstalled = path.join(homes.grok!, "plugins", "grok-muted");
  makePlugin(grokInstalled, { name: "grok-muted", version: "1.0.0" }, "grok-skill", ".grok-plugin");

  const agyInstalled = path.join(homes.gemini, "plugins", "agy-companion");
  makePlugin(agyInstalled, { name: "agy-companion", version: "1.0.0" }, "agy-skill", "");

  return {
    homes,
    settingsFiles: {
      claude: path.join(homes.claude, "settings.json"),
      codex: path.join(homes.codex, "config.toml"),
      grok: path.join(homes.grok!, "config.toml"),
      antigravity: path.join(homes.gemini, "config.json"),
    },
  };
}

const CONFIGURED_TEXT = {
  claude: JSON.stringify({
    enabledPlugins: {
      "default-off@team": true,
      "review-tools@team": true,
      "gamma-pack@skills-dir": false,
    },
  }) + "\n",
  codex: '[plugins."codex-lint@community"]\nenabled = true\n',
  grok: '[plugins]\ndisabled = ["grok-muted"]\n',
  antigravity: JSON.stringify({ plugins: { "agy-companion": { enabled: false } } }) + "\n",
};

function pluginById(report: NativePluginReport, id: string) {
  const found = report.plugins.find((p) => p.id === id);
  assert.ok(found, `expected plugin ${id} in ${JSON.stringify(report.plugins.map((p) => p.id))}`);
  return found;
}

function runCli(home: string, packdeckHome: string, extraArgs: string[]): string {
  return execFileSync(process.execPath, [bin, "native-plugins", ...extraArgs], {
    env: {
      ...fileOnlyEnv(home),
      PACKDECK_HOME: packdeckHome,
      PACKDECK_REGISTER_CLI: "0",
    },
    encoding: "utf8",
  });
}

// Intent (PACK-1239 & VISION.md): whenever an agent settings file cannot be read or has an unrecognized plugins field,
// scanNativePlugins marks the report incomplete and reports installed plugins from that agent as state "unknown" with a
// could-not-read detail instead of On, Off, or without-entry claims; plugins from agents with readable settings stay
// unaffected, readable empty/absent settings keep normal defaults, and no scan changes any file on disk.
test("bounded check: unreadable or invalid agent settings report installed plugins as unknown with could-not-read details across all four agents", {
  skip: readsEverything,
}, (t) => {
  const root = scratchFolder(t, "packdeck-unread-state-");

  type PlainMode = "absent" | "readable-empty" | "readable-configured" | "plain-unreadable" | "plain-folder" | "oversized" | "invalid-json" | "non-object-json" | "unrecognized-field";
  const agentSpecs = [
    {
      agent: "claude" as const,
      label: "Claude Code",
      fileLabel: "settings.json",
      kind: "json" as const,
      maxBytes: 256 * 1024,
      empty: "{}\n",
      configured: CONFIGURED_TEXT.claude,
      unrecognized: JSON.stringify({ enabledPlugins: "not-an-object" }),
      unrecognizedWarn: "Claude Code: settings.json has an unrecognized enabledPlugins field",
      unrecognizedDetail: "Could not read settings.json enabledPlugins",
    },
    {
      agent: "codex" as const,
      label: "Codex",
      fileLabel: "config.toml",
      kind: "toml" as const,
      maxBytes: 512 * 1024,
      empty: "",
      configured: CONFIGURED_TEXT.codex,
      unrecognized: "",
      unrecognizedWarn: "",
      unrecognizedDetail: "",
    },
    {
      agent: "grok" as const,
      label: GROK_LABEL,
      fileLabel: "config.toml",
      kind: "toml" as const,
      maxBytes: 512 * 1024,
      empty: "",
      configured: CONFIGURED_TEXT.grok,
      unrecognized: "",
      unrecognizedWarn: "",
      unrecognizedDetail: "",
    },
    {
      agent: "antigravity" as const,
      label: "Antigravity",
      fileLabel: "config.json",
      kind: "json" as const,
      maxBytes: 256 * 1024,
      empty: "{}\n",
      configured: CONFIGURED_TEXT.antigravity,
      unrecognized: JSON.stringify({ plugins: ["not-an-object"] }),
      unrecognizedWarn: "Antigravity: config.json has an unrecognized plugins field",
      unrecognizedDetail: "Could not read config.json plugins",
    },
  ];

  for (const spec of agentSpecs) {
    const modes: PlainMode[] = [
      "absent",
      "readable-empty",
      "readable-configured",
      "plain-unreadable",
      "plain-folder",
      "oversized",
      ...(spec.kind === "json" ? (["invalid-json", "non-object-json", "unrecognized-field"] as const) : []),
    ];

    for (const mode of modes) {
      const home = path.join(root, `plain-${spec.agent}-${mode}`);
      const { homes, settingsFiles } = seedInstalledPlugins(home);
      const file = settingsFiles[spec.agent];
      if (mode === "readable-empty") write(file, spec.empty);
      else if (mode === "readable-configured" || mode === "plain-unreadable") write(file, spec.configured);
      else if (mode === "plain-folder") fs.mkdirSync(file, { recursive: true });
      else if (mode === "oversized") {
        write(file, spec.kind === "json" ? `{"pad":"${"x".repeat(spec.maxBytes + 1024)}"}` : `# ${"x".repeat(spec.maxBytes + 1024)}\n`);
      } else if (mode === "invalid-json") write(file, "{ broken");
      else if (mode === "non-object-json") write(file, "[]");
      else if (mode === "unrecognized-field") write(file, spec.unrecognized);

      const before = contents(home);
      const reopen = mode === "plain-unreadable" ? denyRead(file) : undefined;
      const unread = mode !== "absent" && mode !== "readable-empty" && mode !== "readable-configured";
      const expectedDetail = mode === "unrecognized-field" ? spec.unrecognizedDetail : `Could not read ${spec.fileLabel}`;
      const context = `${spec.agent} ${mode}`;

      try {
        const report = scanNativePlugins(homes, homes.packdeck);
        assert.equal(report.incomplete, unread ? true : undefined, `${context}: incomplete`);
        assert.equal(report.warnings.length, unread ? 1 : 0, `${context}: warning count`);
        if (unread) {
          assert.ok(report.warnings[0].startsWith(`${spec.label}: `), `${context}: warning prefix`);
          if (mode === "unrecognized-field") assert.equal(report.warnings[0], spec.unrecognizedWarn, `${context}: unrecognized warning`);
        }

        if (spec.agent === "claude") {
          const defaultOff = pluginById(report, "claude:default-off@team");
          const normal = pluginById(report, "claude:review-tools@team");
          const skillsDir = pluginById(report, "claude:gamma-pack@skills-dir");
          if (unread) {
            assert.equal(defaultOff.state, "unknown", `${context}: default-off state`);
            assert.equal(defaultOff.stateDetail, expectedDetail, `${context}: default-off detail`);
            assert.equal(normal.state, "unknown", `${context}: normal state`);
            assert.equal(normal.stateDetail, expectedDetail, `${context}: normal detail`);
            assert.equal(skillsDir.state, "unknown", `${context}: skills-dir state`);
            assert.equal(skillsDir.stateDetail, expectedDetail, `${context}: skills-dir detail`);
          } else if (mode === "readable-configured") {
            assert.equal(defaultOff.state, "on", `${context}: default-off state`);
            assert.equal(defaultOff.stateDetail, "Enabled in settings.json enabledPlugins", `${context}: default-off detail`);
            assert.equal(normal.state, "on", `${context}: normal state`);
            assert.equal(normal.stateDetail, "Enabled in settings.json enabledPlugins", `${context}: normal detail`);
            assert.equal(skillsDir.state, "off", `${context}: skills-dir state`);
            assert.equal(skillsDir.stateDetail, "Disabled in settings.json enabledPlugins", `${context}: skills-dir detail`);
          } else {
            assert.equal(defaultOff.state, "off", `${context}: default-off state`);
            assert.equal(defaultOff.stateDetail, "Manifest defaultEnabled is false", `${context}: default-off detail`);
            assert.equal(normal.state, "unknown", `${context}: normal state`);
            assert.equal(normal.stateDetail, "Installed without an explicit enabledPlugins entry", `${context}: normal detail`);
            assert.equal(skillsDir.state, "on", `${context}: skills-dir state`);
            assert.equal(skillsDir.stateDetail, "Enabled by presence in ~/.claude/skills", `${context}: skills-dir detail`);
          }
        } else if (spec.agent === "codex") {
          const codex = pluginById(report, "codex:codex-lint@community");
          if (unread) {
            assert.equal(codex.state, "unknown", `${context}: state`);
            assert.equal(codex.stateDetail, expectedDetail, `${context}: detail`);
          } else if (mode === "readable-configured") {
            assert.equal(codex.state, "on", `${context}: state`);
            assert.equal(codex.stateDetail, "Enabled in config.toml", `${context}: detail`);
          } else {
            assert.equal(codex.state, "unknown", `${context}: state`);
            assert.equal(codex.stateDetail, "Cached without an explicit config.toml entry", `${context}: detail`);
          }
        } else if (spec.agent === "grok") {
          const grok = pluginById(report, "grok:grok-muted");
          if (unread) {
            assert.equal(grok.state, "unknown", `${context}: state`);
            assert.equal(grok.stateDetail, expectedDetail, `${context}: detail`);
          } else if (mode === "readable-configured") {
            assert.equal(grok.state, "off", `${context}: state`);
            assert.equal(grok.stateDetail, "Disabled in config.toml [plugins].disabled", `${context}: detail`);
          } else {
            assert.equal(grok.state, "off", `${context}: state`);
            assert.equal(grok.stateDetail, "Off by default. Not listed in config.toml [plugins].enabled", `${context}: detail`);
          }
        } else {
          const agy = pluginById(report, "antigravity:agy-companion");
          if (unread) {
            assert.equal(agy.state, "unknown", `${context}: state`);
            assert.equal(agy.stateDetail, expectedDetail, `${context}: detail`);
          } else if (mode === "readable-configured") {
            assert.equal(agy.state, "off", `${context}: state`);
            assert.equal(agy.stateDetail, "Disabled in config.json plugins", `${context}: detail`);
          } else {
            assert.equal(agy.state, "on", `${context}: state`);
            assert.equal(agy.stateDetail, "Present in plugins folder (no explicit disable in config.json)", `${context}: detail`);
          }
        }
      } finally {
        reopen?.();
      }
      assert.deepEqual(contents(home), before, `${context}: files unchanged`);
    }
  }

  for (const emptyCase of [
    { name: "claude-unrecognized", rel: [".claude", "settings.json"], text: '{"enabledPlugins":[]}', warn: "Claude Code: settings.json has an unrecognized enabledPlugins field" },
    { name: "agy-unrecognized", rel: [".gemini", "config", "config.json"], text: '{"plugins":null}', warn: "Antigravity: config.json has an unrecognized plugins field" },
  ]) {
    const home = path.join(root, `empty-${emptyCase.name}`);
    const homes = defaultHomes(home);
    write(path.join(home, ...emptyCase.rel), emptyCase.text);
    const before = contents(home);
    const report = scanNativePlugins(homes, homes.packdeck);
    assert.deepEqual(report.plugins, [], emptyCase.name);
    assert.equal(report.incomplete, true, `${emptyCase.name}: incomplete`);
    assert.deepEqual(report.warnings, [emptyCase.warn], `${emptyCase.name}: warnings`);
    assert.deepEqual(contents(home), before, `${emptyCase.name}: files unchanged`);
  }

  const subsetHome = path.join(root, "all-16-subsets");
  const { homes: subsetHomes, settingsFiles: subsetFiles } = seedInstalledPlugins(subsetHome);
  for (const [agent, text] of Object.entries(CONFIGURED_TEXT) as Array<[keyof typeof CONFIGURED_TEXT, string]>) {
    write(subsetFiles[agent], text);
  }
  const subsetBefore = contents(subsetHome);
  const agents = ["claude", "codex", "grok", "antigravity"] as const;

  for (let mask = 0; mask < 16; mask += 1) {
    const closedAgents = new Set(agents.filter((_, idx) => (mask & (1 << idx)) !== 0));
    const reopens: Array<() => void> = [];
    const context = `subset [${[...closedAgents].join(",") || "none"}]`;
    try {
      for (const agent of closedAgents) reopens.push(denyRead(subsetFiles[agent]));
      const report = scanNativePlugins(subsetHomes, subsetHomes.packdeck);
      assert.equal(report.incomplete, closedAgents.size > 0 ? true : undefined, `${context}: incomplete`);
      assert.equal(report.warnings.length, closedAgents.size, `${context}: warning count`);

      const claudeClosed = closedAgents.has("claude");
      const codexClosed = closedAgents.has("codex");
      const grokClosed = closedAgents.has("grok");
      const agyClosed = closedAgents.has("antigravity");

      assert.equal(pluginById(report, "claude:default-off@team").state, claudeClosed ? "unknown" : "on", `${context}: default-off`);
      assert.equal(pluginById(report, "claude:default-off@team").stateDetail, claudeClosed ? "Could not read settings.json" : "Enabled in settings.json enabledPlugins");
      assert.equal(pluginById(report, "claude:review-tools@team").state, claudeClosed ? "unknown" : "on", `${context}: review-tools`);
      assert.equal(pluginById(report, "claude:review-tools@team").stateDetail, claudeClosed ? "Could not read settings.json" : "Enabled in settings.json enabledPlugins");
      assert.equal(pluginById(report, "claude:gamma-pack@skills-dir").state, claudeClosed ? "unknown" : "off", `${context}: gamma-pack`);
      assert.equal(pluginById(report, "claude:gamma-pack@skills-dir").stateDetail, claudeClosed ? "Could not read settings.json" : "Disabled in settings.json enabledPlugins");

      assert.equal(pluginById(report, "codex:codex-lint@community").state, codexClosed ? "unknown" : "on", `${context}: codex`);
      assert.equal(pluginById(report, "codex:codex-lint@community").stateDetail, codexClosed ? "Could not read config.toml" : "Enabled in config.toml");

      assert.equal(pluginById(report, "grok:grok-muted").state, grokClosed ? "unknown" : "off", `${context}: grok`);
      assert.equal(pluginById(report, "grok:grok-muted").stateDetail, grokClosed ? "Could not read config.toml" : "Disabled in config.toml [plugins].disabled");

      assert.equal(pluginById(report, "antigravity:agy-companion").state, agyClosed ? "unknown" : "off", `${context}: antigravity`);
      assert.equal(pluginById(report, "antigravity:agy-companion").stateDetail, agyClosed ? "Could not read config.json" : "Disabled in config.json plugins");

      const expectedUnknown = (claudeClosed ? 3 : 0) + (codexClosed ? 1 : 0) + (grokClosed ? 1 : 0) + (agyClosed ? 1 : 0);
      const expectedOn = (claudeClosed ? 0 : 2) + (codexClosed ? 0 : 1);
      const expectedOff = (claudeClosed ? 0 : 1) + (grokClosed ? 0 : 1) + (agyClosed ? 0 : 1);
      assert.equal(report.summary.unknown, expectedUnknown, `${context}: summary.unknown`);
      assert.equal(report.summary.on, expectedOn, `${context}: summary.on`);
      assert.equal(report.summary.off, expectedOff, `${context}: summary.off`);
    } finally {
      for (const reopen of reopens) reopen();
    }
    assert.deepEqual(contents(subsetHome), subsetBefore, `${context}: files unchanged`);
  }

  const cliPackdeckHome = path.join(root, "cli-packdeck");
  const reopenAll = Object.values(subsetFiles).map((file) => denyRead(file));
  try {
    const cliText = runCli(subsetHome, cliPackdeckHome, []);
    assert.match(cliText, /The plugin list may be incomplete\./);
    assert.match(cliText, /Antigravity · agy-companion · unknown/);
    assert.match(cliText, /Claude Code · default-off@team · unknown/);
    assert.match(cliText, /Claude Code · gamma-pack@skills-dir · unknown/);
    assert.match(cliText, /Claude Code · review-tools@team · unknown/);
    assert.match(cliText, /Codex · codex-lint@community · unknown/);
    assert.match(cliText, /Grok Build terminal · grok-muted · unknown/);

    const cliJson = JSON.parse(runCli(subsetHome, cliPackdeckHome, ["--json"])) as NativePluginReport;
    assert.equal(cliJson.incomplete, true);
    assert.equal(cliJson.summary.unknown, 6);
    assert.equal(cliJson.summary.on, 0);
    assert.equal(cliJson.summary.off, 0);
    assert.equal(pluginById(cliJson, "antigravity:agy-companion").stateDetail, "Could not read config.json");
    assert.equal(pluginById(cliJson, "claude:default-off@team").stateDetail, "Could not read settings.json");
    assert.equal(pluginById(cliJson, "claude:gamma-pack@skills-dir").stateDetail, "Could not read settings.json");
    assert.equal(pluginById(cliJson, "claude:review-tools@team").stateDetail, "Could not read settings.json");
    assert.equal(pluginById(cliJson, "codex:codex-lint@community").stateDetail, "Could not read config.toml");
    assert.equal(pluginById(cliJson, "grok:grok-muted").stateDetail, "Could not read config.toml");
  } finally {
    for (const reopen of reopenAll) reopen();
  }
  assert.deepEqual(contents(subsetHome), subsetBefore, "CLI parity: files unchanged");
});

// Intent (PACK-1239): linked agent settings files that cannot be read or lead outside allowed folders also report
// installed plugins from that agent as unknown with a could-not-read detail without changing any file on disk.
test("bounded check: unreadable or outside linked agent settings report installed plugins as unknown with could-not-read details", {
  skip: readsEverything || passesThrough,
}, (t) => {
  const root = scratchFolder(t, "packdeck-unread-state-links-");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(outsideDir, { recursive: true });

  const layouts = [
    { name: "linked-readable", unread: false },
    { name: "linked-closed-parent", unread: true },
    { name: "linked-unreadable-target", unread: true },
    { name: "linked-dangling", unread: true },
    { name: "linked-directory", unread: true },
    { name: "linked-outside", unread: true },
  ] as const;

  const agentSpecs = [
    {
      agent: "claude" as const,
      fileLabel: "settings.json",
      configured: CONFIGURED_TEXT.claude,
      expectedReadable: [
        { id: "claude:default-off@team", state: "on", detail: "Enabled in settings.json enabledPlugins" },
        { id: "claude:review-tools@team", state: "on", detail: "Enabled in settings.json enabledPlugins" },
        { id: "claude:gamma-pack@skills-dir", state: "off", detail: "Disabled in settings.json enabledPlugins" },
      ],
    },
    {
      agent: "codex" as const,
      fileLabel: "config.toml",
      configured: CONFIGURED_TEXT.codex,
      expectedReadable: [
        { id: "codex:codex-lint@community", state: "on", detail: "Enabled in config.toml" },
      ],
    },
    {
      agent: "grok" as const,
      fileLabel: "config.toml",
      configured: CONFIGURED_TEXT.grok,
      expectedReadable: [
        { id: "grok:grok-muted", state: "off", detail: "Disabled in config.toml [plugins].disabled" },
      ],
    },
    {
      agent: "antigravity" as const,
      fileLabel: "config.json",
      configured: CONFIGURED_TEXT.antigravity,
      expectedReadable: [
        { id: "antigravity:agy-companion", state: "off", detail: "Disabled in config.json plugins" },
      ],
    },
  ];

  for (const spec of agentSpecs) {
    for (const layout of layouts) {
      const home = path.join(root, `${spec.agent}-${layout.name}`);
      const { homes, settingsFiles } = seedInstalledPlugins(home);
      const dotfiles = path.join(home, "dotfiles");
      const linkPath = settingsFiles[spec.agent];
      const localTarget = path.join(dotfiles, `${spec.agent}-${spec.fileLabel}`);
      const externalTarget = path.join(outsideDir, `${spec.agent}-${layout.name}-${spec.fileLabel}`);
      let toClose: string | undefined;

      if (layout.name === "linked-readable" || layout.name === "linked-closed-parent" || layout.name === "linked-unreadable-target") {
        write(localTarget, spec.configured);
        fs.symlinkSync(localTarget, linkPath);
        if (layout.name === "linked-closed-parent") toClose = dotfiles;
        if (layout.name === "linked-unreadable-target") toClose = localTarget;
      } else if (layout.name === "linked-dangling") {
        fs.mkdirSync(dotfiles, { recursive: true });
        fs.symlinkSync(path.join(dotfiles, "missing-config"), linkPath);
      } else if (layout.name === "linked-directory") {
        fs.mkdirSync(dotfiles, { recursive: true });
        fs.symlinkSync(dotfiles, linkPath);
      } else if (layout.name === "linked-outside") {
        write(externalTarget, spec.configured);
        fs.symlinkSync(externalTarget, linkPath);
      }

      const before = contents(home);
      const reopen = toClose ? denyRead(toClose) : undefined;
      const context = `${spec.agent} ${layout.name}`;

      try {
        const report = scanNativePlugins(homes, homes.packdeck);
        assert.equal(report.incomplete, layout.unread ? true : undefined, `${context}: incomplete`);
        assert.equal(report.warnings.length, layout.unread ? 1 : 0, `${context}: warning count`);
        for (const expected of spec.expectedReadable) {
          const plugin = pluginById(report, expected.id);
          if (layout.unread) {
            assert.equal(plugin.state, "unknown", `${context} ${expected.id}: state`);
            assert.equal(plugin.stateDetail, `Could not read ${spec.fileLabel}`, `${context} ${expected.id}: detail`);
          } else {
            assert.equal(plugin.state, expected.state, `${context} ${expected.id}: state`);
            assert.equal(plugin.stateDetail, expected.detail, `${context} ${expected.id}: detail`);
          }
        }
      } finally {
        reopen?.();
      }
      assert.deepEqual(contents(home), before, `${context}: files unchanged`);
    }
  }
});
