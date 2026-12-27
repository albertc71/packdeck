import assert from "node:assert/strict";
import { hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// Grok Build’s user guide (09-plugins) and registry.rs: the user must opt in by name or ID, and a disable wins.
// PluginId::new in discovery.rs uses the first four SHA-256 bytes of the canonical plugin directory, not its alias.
test("Grok Build matches each pair of enabled and disabled selectors without listing a matching setting twice", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-lists-"));
  const config = path.join(homes.grok, "config.toml");
  const folder = "notes";
  const name = "release-notes";
  const stored = path.join(homes.grok, "extensions");
  write(path.join(stored, folder, ".grok-plugin", "plugin.json"), JSON.stringify({ name }));
  fs.symlinkSync(stored, path.join(homes.grok, "plugins"), process.platform === "win32" ? "junction" : "dir");
  const key = hash("sha256", path.join(stored, folder)).slice(0, 8);
  const id = `user/${key}/${name}`;
  const stale = `user/${key[0] === "0" ? "1" : "0"}${key.slice(1)}/${name}`;
  const choices = [
    { entries: [], matches: false },
    { entries: [folder], matches: false },
    { entries: [name.toUpperCase()], matches: false },
    { entries: [`project/${key}/${name}`], matches: false },
    { entries: [stale], matches: false },
    { entries: [name], matches: true },
    { entries: [id], matches: true },
    { entries: [name, id], matches: true },
  ];
  for (const enabled of choices) {
    for (const disabled of choices) {
      const text = `[plugins]\nenabled = ${JSON.stringify(enabled.entries)}\ndisabled = ${JSON.stringify(disabled.entries)}\n`;
      write(config, text);
      const { plugins, summary } = scanNativePlugins(homes);
      const active = enabled.matches && !disabled.matches;
      const installed = plugins.filter((p) => p.installPath);
      assert.deepEqual(installed.map((p) => [p.id, p.name, p.state]), [["grok:notes", name, active ? "on" : "off"]], text);
      assert.equal(summary.on, Number(active), text);
      const unmatched = new Set([...enabled.entries, ...disabled.entries].filter((s) => s !== folder && s !== name && s !== id));
      assert.deepEqual(plugins.filter((p) => !p.installPath).map((p) => p.pluginId).sort(), [...unmatched].sort(), text);
      if (disabled.matches) assert.match(installed[0].stateDetail, /disabled/i, text);
    }
  }
});

// A folder alone used to say On. Grok reads TOML arrays, not Codex’s per-plugin enabled flag.
test("Grok Build defaults to Off and reads the plugin lists as tables, dotted keys or inline tables", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-default-"));
  const config = path.join(homes.grok, "config.toml");
  write(path.join(homes.grok, "plugins", "docs", "plugin.json"), '{"name":"docs"}');
  for (const [toml, expected] of [
    [null, "off"],
    ['[plugins.docs]\nenabled = true', "off"],
    ['[plugins]\nenabled = [\n  # "manual"\n  \'docs\',\n]\n[plugins.docs]\nenabled = false', "on"],
    ['plugins.enabled = ["docs"]', "on"],
    ['plugins = { enabled = ["docs"], disabled = ["docs"] }', "off"],
    ['plugins = { enabled = ["docs"] }', "on"],
    ['[plugins]\nenabled = ["docs"]\ndisabled = ["""docs"""]', "off"],
    ['[plugins]\nenabled = ["docs"]\ndisabled = [', "unknown"],
  ] as const) {
    if (toml) write(config, `${toml}\n`);
    const { plugins } = scanNativePlugins(homes);
    assert.deepEqual(plugins.map((p) => p.state), [expected], toml ?? "no config.toml");
    if (!toml) assert.match(plugins[0].stateDetail, /not .*enabled|off by default/i);
  }
});

// An enabled name does not make a rejected manifest loadable. Grok’s collect_plugin and resolve_name_conflicts
// also require a conventional part without a manifest, and keep only the first directory for the same user name.
test("Grok Build never marks skipped plugin candidates On, even with matching settings", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-candidates-"));
  const root = path.join(homes.grok, "plugins");
  for (const [folder, manifest] of [
    ["legacy", '{"name":'],
    ["preview", '{"name":"-preview"}'],
    ["review", '{"name":"review","commands":false}'],
    ["drafts", '{}'],
    [".team", '{"name":"team-tools"}'],
    ["team-backup", '{"name":"team-tools"}'],
  ]) {
    write(path.join(root, folder, "plugin.json"), manifest);
    write(path.join(root, folder, "commands", "review.md"), "Review this change.\n");
  }
  write(path.join(root, "legacy", ".grok-plugin", "plugin.json"), '{"name":"legacy"}');
  write(path.join(root, "empty", "README.md"), "No commands yet.\n");
  write(path.join(root, "Check_Repo", "commands", "status.md"), "Summarize the working tree.\n");
  write(path.join(homes.grok, "config.toml"), '[plugins]\nenabled = ["legacy", "-preview", "review", "drafts", "team-tools", "empty", "check-repo"]\n');
  const { plugins } = scanNativePlugins(homes);
  assert.equal(plugins.length, 8);
  assert.deepEqual(new Map(plugins.filter((p) => p.state === "on").map((p) => [p.pluginId, p.name])), new Map([
    [".team", "team-tools"], ["Check_Repo", "check-repo"],
  ]));
});
