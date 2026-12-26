import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { agentName } from "../src/harness-registry.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { contents } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const NO_ENTRY_WARNING = "Listed in settings.json enabledPlugins without an installed_plugins.json entry";

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function makePlugin(dir: string, name: string, skill: string): void {
  write(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
  write(path.join(dir, "skills", skill, "SKILL.md"), `---\nname: ${skill}\n---\n`);
}

function cliOutput(home: string): string {
  return execFileSync(process.execPath, [bin, "native-plugins"], {
    env: fileOnlyEnv(home),
    encoding: "utf8",
  });
}

// Intent: when an agent's plugin settings file or Claude Code's plugins/installed_plugins.json cannot be read,
// scanNativePlugins marks the report incomplete (so packdeck native-plugins and the Third-party plugins tab do not
// claim no plugins were found) and never claims an enabled Claude Code plugin has no installed_plugins.json entry;
// when readable files genuinely lack that entry or contain no plugins, those claims still appear and nothing is written.
test("bounded check: unreadable or invalid agent settings and installed_plugins.json mark the scan incomplete and hold back false no-entry claims", {
  skip: readsEverything,
}, (t) => {
  const root = scratchFolder(t, "packdeck-unread-settings-");

  const catalogStates = [
    { name: "absent", setup: () => {}, closeFile: false, unread: false, hasEntry: false, warn: null },
    { name: "readable-empty", setup: (f: string) => write(f, JSON.stringify({ version: 2, plugins: {} })), closeFile: false, unread: false, hasEntry: false, warn: null },
    { name: "readable-present", setup: (f: string, installPath: string) => write(f, JSON.stringify({ version: 2, plugins: { "review-tools@team": [{ scope: "user", installPath, version: "1.0.0" }] } })), closeFile: false, unread: false, hasEntry: true, warn: null },
    { name: "plain-unreadable", setup: (f: string, installPath: string) => write(f, JSON.stringify({ version: 2, plugins: { "review-tools@team": [{ scope: "user", installPath, version: "1.0.0" }] } })), closeFile: true, unread: true, hasEntry: false, warn: "Claude Code: Could not read plugins/installed_plugins.json" },
    { name: "invalid-json", setup: (f: string) => write(f, "{ broken json"), closeFile: false, unread: true, hasEntry: false, warn: "Claude Code: Invalid JSON in plugins/installed_plugins.json" },
    { name: "non-object-json", setup: (f: string) => write(f, "[]"), closeFile: false, unread: true, hasEntry: false, warn: "Claude Code: Expected a JSON object in plugins/installed_plugins.json" },
    { name: "unrecognized-plugins", setup: (f: string) => write(f, JSON.stringify({ version: 2, plugins: "not-an-object" })), closeFile: false, unread: true, hasEntry: false, warn: "Claude Code: plugins/installed_plugins.json has an unrecognized plugins field" },
    { name: "oversized", setup: (f: string) => write(f, `{"version":2,"plugins":{},"pad":"${"x".repeat(260 * 1024)}"}`), closeFile: false, unread: true, hasEntry: false, warn: /Skipped oversized file.*plugins\/installed_plugins\.json/ },
  ];

  for (const state of catalogStates) {
    for (const enabled of [true, false]) {
      const home = path.join(root, `claude-${state.name}-${enabled ? "enabled" : "empty"}`);
      const homes = defaultHomes(home);
      const installPath = path.join(homes.claude, "plugins", "cache", "team", "review-tools", "1.0.0");
      makePlugin(installPath, "review-tools", "tidy");
      write(path.join(homes.claude, "settings.json"), JSON.stringify(enabled ? { enabledPlugins: { "review-tools@team": true } } : {}));
      const installedFile = path.join(homes.claude, "plugins", "installed_plugins.json");
      state.setup(installedFile, installPath);
      const before = contents(home);
      const reopen = state.closeFile ? denyRead(installedFile) : undefined;
      const context = `Claude installed_plugins.json ${state.name} (${enabled ? "enabled" : "empty"})`;
      try {
        const report = scanNativePlugins(homes, homes.packdeck);
        assert.equal(report.incomplete, state.unread ? true : undefined, `${context}: incomplete`);
        if (state.warn === null) {
          assert.deepEqual(report.warnings, [], `${context}: warnings`);
        } else if (typeof state.warn === "string") {
          assert.deepEqual(report.warnings, [state.warn], `${context}: warnings`);
        } else {
          assert.equal(report.warnings.length, 1, `${context}: warning count`);
          assert.match(report.warnings[0], state.warn, `${context}: warning text`);
        }

        const plugin = report.plugins.find((p) => p.id === "claude:review-tools@team");
        if (enabled || state.hasEntry) {
          assert.ok(plugin, `${context}: expected review-tools@team`);
          assert.equal(plugin.state, enabled ? "on" : "unknown", `${context}: state`);
          assert.equal(plugin.installPath, state.hasEntry ? installPath : null, `${context}: installPath`);
          assert.equal(plugin.installationUnknown, !state.hasEntry && state.unread ? true : undefined, `${context}: installationUnknown`);
          assert.deepEqual(plugin.parts.skills, state.hasEntry ? ["tidy"] : [], `${context}: skills`);
          const expectNoEntry = enabled && !state.hasEntry && !state.unread;
          assert.deepEqual(plugin.warnings, expectNoEntry ? [NO_ENTRY_WARNING] : [], `${context}: plugin warnings`);
        } else {
          assert.equal(plugin, undefined, `${context}: unexpected plugin`);
        }
      } finally {
        reopen?.();
      }
      assert.deepEqual(contents(home), before, `${context}: files unchanged`);
    }
  }

  const fiveFiles = [
    { id: "claude-settings", agent: "Claude Code", rel: [".claude", "settings.json"], kind: "json" as const, maxBytes: 256 * 1024, empty: "{}\n" },
    { id: "claude-installed", agent: "Claude Code", rel: [".claude", "plugins", "installed_plugins.json"], kind: "json" as const, maxBytes: 256 * 1024, empty: '{"version":2,"plugins":{}}\n' },
    { id: "codex-config", agent: "Codex", rel: [".codex", "config.toml"], kind: "toml" as const, maxBytes: 512 * 1024, empty: "" },
    { id: "grok-config", agent: agentName("grok"), rel: [".grok", "config.toml"], kind: "toml" as const, maxBytes: 512 * 1024, empty: "" },
    { id: "agy-config", agent: "Antigravity", rel: [".gemini", "config", "config.json"], kind: "json" as const, maxBytes: 256 * 1024, empty: "{}\n" },
  ];
  for (const spec of fiveFiles) {
    const modes = [
      { name: "absent", unread: false },
      { name: "readable-empty", unread: false },
      { name: "plain-unreadable", unread: true },
      { name: "oversized", unread: true },
      ...(spec.kind === "json" ? [{ name: "invalid-json", unread: true }, { name: "non-object-json", unread: true }] : []),
    ];
    for (const mode of modes) {
      const home = path.join(root, `empty-${spec.id}-${mode.name}`);
      const homes = defaultHomes(home);
      fs.mkdirSync(home, { recursive: true });
      const file = path.join(home, ...spec.rel);
      let reopen: (() => void) | undefined;
      if (mode.name === "readable-empty") write(file, spec.empty);
      else if (mode.name === "plain-unreadable") { write(file, spec.empty); reopen = denyRead(file); }
      else if (mode.name === "oversized") write(file, spec.kind === "json" ? `{"pad":"${"x".repeat(spec.maxBytes + 1024)}"}` : `# ${"x".repeat(spec.maxBytes + 1024)}\n`);
      else if (mode.name === "invalid-json") write(file, "{ broken");
      else if (mode.name === "non-object-json") write(file, "[]");

      const context = `Empty home ${spec.id} ${mode.name}`;
      try {
        const report = scanNativePlugins(homes, homes.packdeck);
        assert.deepEqual(report.plugins, [], `${context}: plugins`);
        assert.equal(report.incomplete, mode.unread ? true : undefined, `${context}: incomplete`);
        assert.equal(report.warnings.length, mode.unread ? 1 : 0, `${context}: warning count`);
        if (mode.unread) assert.ok(report.warnings[0].startsWith(`${spec.agent}: `), `${context}: warning prefix`);
      } finally {
        reopen?.();
      }
    }
  }

  const cliHome = path.join(root, "cli-parity");
  fs.mkdirSync(path.join(cliHome, "bin"), { recursive: true });
  assert.match(cliOutput(cliHome), /No installed native agent plugins found\./);

  const codexFile = path.join(cliHome, ".codex", "config.toml");
  write(codexFile, "");
  const reopenCodex = denyRead(codexFile);
  try {
    const out = cliOutput(cliHome);
    assert.match(out, /The plugin list may be incomplete\./);
    assert.match(out, /warning: Codex: Could not read config\.toml/);
    assert.doesNotMatch(out, /No installed native agent plugins found\./);
  } finally {
    reopenCodex();
  }
  assert.match(cliOutput(cliHome), /No installed native agent plugins found\./);

  write(path.join(cliHome, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "review-tools@team": true } }));
  const claudeCatalog = path.join(cliHome, ".claude", "plugins", "installed_plugins.json");
  write(claudeCatalog, JSON.stringify({ version: 2, plugins: {} }));
  assert.match(cliOutput(cliHome), /Listed in settings\.json enabledPlugins without an installed_plugins\.json entry/);
  const reopenCatalog = denyRead(claudeCatalog);
  try {
    const out = cliOutput(cliHome);
    assert.match(out, /The plugin list may be incomplete\./);
    assert.match(out, /warning: Claude Code: Could not read plugins\/installed_plugins\.json/);
    assert.doesNotMatch(out, /without an installed_plugins\.json entry/);
  } finally {
    reopenCatalog();
  }
});

// Intent: linked agent settings files and linked plugins folders that cannot be read or lead outside allowed folders
// also mark the scan incomplete and hold back false no-entry claims without changing any file on disk.
test("bounded check: unreadable or outside linked settings and installed_plugins.json mark the scan incomplete and hold back false no-entry claims", {
  skip: readsEverything || passesThrough,
}, (t) => {
  const root = scratchFolder(t, "packdeck-unread-linked-");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(outsideDir, { recursive: true });

  const linkLayouts = [
    { name: "linked-readable", unread: false, hasEntry: true },
    { name: "linked-closed-parent", unread: true, hasEntry: false },
    { name: "linked-unreadable-target", unread: true, hasEntry: false },
    { name: "linked-dangling", unread: true, hasEntry: false },
    { name: "linked-directory", unread: true, hasEntry: false },
    { name: "linked-outside", unread: true, hasEntry: false },
    { name: "plugins-dir-linked-outside", unread: true, hasEntry: false },
  ] as const;

  for (const layout of linkLayouts) {
    for (const enabled of [true, false]) {
      const home = path.join(root, `claude-link-${layout.name}-${enabled ? "enabled" : "empty"}`);
      const homes = defaultHomes(home);
      const dotfiles = path.join(home, "dotfiles");
      const installPath = path.join(homes.claude, "plugins", "cache", "team", "review-tools", "1.0.0");
      const validCatalog = JSON.stringify({
        version: 2,
        plugins: { "review-tools@team": [{ scope: "user", installPath, version: "1.0.0" }] },
      });
      write(path.join(homes.claude, "settings.json"), JSON.stringify(enabled ? { enabledPlugins: { "review-tools@team": true } } : {}));

      let reopen: (() => void) | undefined;
      if (layout.name === "plugins-dir-linked-outside") {
        const externalPlugins = path.join(outsideDir, `plugins-${enabled ? "enabled" : "empty"}`);
        write(path.join(externalPlugins, "installed_plugins.json"), validCatalog);
        fs.symlinkSync(externalPlugins, path.join(homes.claude, "plugins"), "dir");
      } else {
        makePlugin(installPath, "review-tools", "tidy");
        const localTarget = path.join(dotfiles, "installed_plugins.json");
        const externalTarget = path.join(outsideDir, `installed-${layout.name}-${enabled}.json`);
        const installedLink = path.join(homes.claude, "plugins", "installed_plugins.json");
        if (layout.name === "linked-readable" || layout.name === "linked-closed-parent" || layout.name === "linked-unreadable-target") {
          write(localTarget, validCatalog);
          fs.symlinkSync(localTarget, installedLink);
        } else if (layout.name === "linked-dangling") {
          fs.mkdirSync(dotfiles, { recursive: true });
          fs.symlinkSync(path.join(dotfiles, "missing.json"), installedLink);
        } else if (layout.name === "linked-directory") {
          fs.mkdirSync(dotfiles, { recursive: true });
          fs.symlinkSync(dotfiles, installedLink);
        } else if (layout.name === "linked-outside") {
          write(externalTarget, validCatalog);
          fs.symlinkSync(externalTarget, installedLink);
        }
        if (layout.name === "linked-closed-parent") reopen = denyRead(dotfiles);
        if (layout.name === "linked-unreadable-target") reopen = denyRead(localTarget);
      }

      const context = `Claude ${layout.name} (${enabled ? "enabled" : "empty"})`;
      try {
        const report = scanNativePlugins(homes, homes.packdeck);
        assert.equal(report.incomplete, layout.unread ? true : undefined, `${context}: incomplete`);
        assert.equal(report.warnings.length, layout.unread ? 1 : 0, `${context}: warnings`);
        const plugin = report.plugins.find((p) => p.id === "claude:review-tools@team");
        if (enabled || layout.hasEntry) {
          assert.ok(plugin, `${context}: plugin expected`);
          assert.equal(plugin.installationUnknown, !layout.hasEntry && layout.unread ? true : undefined, `${context}: installationUnknown`);
          assert.deepEqual(plugin.warnings, [], `${context}: no false no-entry warning`);
          assert.deepEqual(plugin.parts.skills, layout.hasEntry ? ["tidy"] : [], `${context}: skills`);
        } else {
          assert.equal(plugin, undefined, `${context}: no plugin expected`);
        }
      } finally {
        reopen?.();
      }
    }
  }

  const fiveFiles = [
    { id: "claude-settings", rel: [".claude", "settings.json"], content: "{}\n" },
    { id: "claude-installed", rel: [".claude", "plugins", "installed_plugins.json"], content: '{"version":2,"plugins":{}}\n' },
    { id: "codex-config", rel: [".codex", "config.toml"], content: "" },
    { id: "grok-config", rel: [".grok", "config.toml"], content: "" },
    { id: "agy-config", rel: [".gemini", "config", "config.json"], content: "{}\n" },
  ];
  const emptyLinkModes = ["linked-closed-parent", "linked-unreadable-target", "linked-dangling", "linked-directory", "linked-outside"] as const;
  for (const spec of fiveFiles) {
    for (const mode of emptyLinkModes) {
      const home = path.join(root, `empty-link-${spec.id}-${mode}`);
      const homes = defaultHomes(home);
      const dotfiles = path.join(home, "dotfiles");
      fs.mkdirSync(dotfiles, { recursive: true });
      const file = path.join(home, ...spec.rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const local = path.join(dotfiles, "target");
      const external = path.join(outsideDir, `${spec.id}-${mode}`);
      let reopen: (() => void) | undefined;
      if (mode === "linked-closed-parent") {
        write(local, spec.content);
        fs.symlinkSync(local, file);
      } else if (mode === "linked-unreadable-target") {
        write(local, spec.content);
        fs.symlinkSync(local, file);
      } else if (mode === "linked-dangling") {
        fs.symlinkSync(path.join(dotfiles, "missing"), file);
      } else if (mode === "linked-directory") {
        fs.symlinkSync(dotfiles, file);
      } else {
        write(external, spec.content);
        fs.symlinkSync(external, file);
      }
      const before = contents(home);
      if (mode === "linked-closed-parent") reopen = denyRead(dotfiles);
      else if (mode === "linked-unreadable-target") reopen = denyRead(local);
      const context = `Empty link ${spec.id} ${mode}`;
      try {
        const report = scanNativePlugins(homes, homes.packdeck);
        assert.deepEqual(report.plugins, [], `${context}: plugins`);
        assert.equal(report.incomplete, true, `${context}: incomplete`);
        assert.equal(report.warnings.length, 1, `${context}: warning count`);
      } finally {
        reopen?.();
      }
      assert.deepEqual(contents(home), before, `${context}: files unchanged`);
    }
  }

  // A 0o111 plugins/ folder denies listing without blocking lookup, so unreadable and absent installed_plugins.json must still differ.
  for (const present of [true, false]) {
    const home = path.join(root, `claude-exec-only-${present ? "unreadable" : "absent"}`);
    const homes = defaultHomes(home);
    const pluginsDir = path.join(homes.claude, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "review-tools@team": true } }));
    const catalogFile = path.join(pluginsDir, "installed_plugins.json");
    let reopenFile: (() => void) | undefined;
    if (present) {
      write(catalogFile, JSON.stringify({ version: 2, plugins: {} }));
      reopenFile = denyRead(catalogFile);
    }
    fs.chmodSync(pluginsDir, 0o111);
    try {
      const report = scanNativePlugins(homes, homes.packdeck);
      const plugin = report.plugins.find((p) => p.id === "claude:review-tools@team");
      assert.ok(plugin);
      assert.equal(report.incomplete, true);
      assert.equal(plugin.installationUnknown, present ? true : undefined);
      assert.deepEqual(plugin.warnings, present ? [] : [NO_ENTRY_WARNING]);
    } finally {
      fs.chmodSync(pluginsDir, 0o755);
      reopenFile?.();
    }
  }
});
