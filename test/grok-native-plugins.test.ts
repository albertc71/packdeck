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
    const { plugins, incomplete } = scanNativePlugins(homes);
    assert.deepEqual(plugins.map((p) => p.state), [expected], toml ?? "no config.toml");
    assert.equal(incomplete, expected === "unknown" ? true : undefined, toml ?? "no config.toml");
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

// README’s Claude fallback and add_unlisted_claude_plugins: only an explicit name supersedes the user setting.
test("Grok Build inherits Claude’s user settings by name only before import, even with an ID in either list", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-compat-"));
  const folder = path.join(homes.grok, "plugins", "manual");
  write(path.join(folder, "plugin.json"), '{"name":"docs"}');
  const id = `user/${hash("sha256", folder).slice(0, 8)}/docs`;
  const userSettings = path.join(homes.claude, "settings.json");
  homes.claude = path.join(homes.userHome, "other-claude");
  for (const imported of [false, true]) {
    for (const [setting, inherited] of [
      [{ "docs@team": true }, "on"],
      [{ "docs@team": false }, "off"],
      [{ "docs@team": false, "docs@office": true }, "off"],
    ] as const) {
      write(userSettings, JSON.stringify({ enabledPlugins: setting }));
      for (const [list, expected] of [
        ["", imported ? "off" : inherited],
        ['enabled = ["docs"]', "on"],
        ['disabled = ["docs"]', "off"],
        [`enabled = ["${id}"]`, imported ? "on" : inherited],
        [`disabled = ["${id}"]`, "off"],
      ]) {
        write(path.join(homes.grok, "config.toml"), `claude_compat.imported = ${imported}\n[plugins]\n${list}\n`);
        const grok = scanNativePlugins(homes).plugins.filter((p) => p.agent === "grok");
        assert.deepEqual(grok.map((p) => [p.name, p.state]), [["docs", expected]], JSON.stringify({ imported, setting, list }));
      }
    }
  }
});

// The README promises a filename and reason even when Grok is the only reader of this settings file.
test("Grok Build reports a broken Claude settings link once without invalidating explicit Grok names", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-settings-link-"));
  fs.mkdirSync(homes.claude);
  fs.symlinkSync(path.join(homes.userHome, "pending"), path.join(homes.claude, "settings.json"), process.platform === "win32" ? "junction" : "file");
  for (const name of ["docs", "notes", "review"]) write(path.join(homes.grok, "plugins", name, "plugin.json"), JSON.stringify({ name }));
  write(path.join(homes.grok, "config.toml"), 'plugins.enabled = ["review"]\n');
  for (const claude of [homes.claude, path.join(homes.userHome, "relocated")]) {
    const { warnings, plugins, incomplete } = scanNativePlugins({ ...homes, claude });
    assert.equal(incomplete, true, claude);
    assert.equal(warnings.length, 1, claude);
    assert.match(warnings[0], /settings\.json.*target not found/);
    assert.deepEqual(plugins.map((p) => [p.name, p.state]), [["docs", "unknown"], ["notes", "unknown"], ["review", "on"]]);
  }
});

// The list must not say On after losing a disable to TOML decoding or environment expansion. Environment values
// are private and may not be the same in the terminal as in Packdeck.
test("Grok Build handles continued strings, invalid lists and unresolved variables without exposing selectors", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-toml-"));
  write(path.join(homes.grok, "plugins", "docs", "plugin.json"), '{"name":"docs"}');
  for (const [text, expected] of [
    ['[plugins]\nenabled=["docs"]\ndisabled=["""do\\\n  cs"""]', "off"],
    ['plugins.enabled = ["""do\\\r\ncs"""]', "on"],
    ['[plugins]\nenabled=["docs"]\ndisabled=[docs]', "unknown"],
    ['plugins.enabled=["docs"]\nplugins.disabled=[,"docs"]', "unknown"],
    ['plugins.enabled=["docs"]\nplugins.disabled=[false,"docs"]', "off"],
    ['plugins={enabled=["docs"], disabled=[docs]}', "unknown"],
    ['plugins={enabled=["docs"], disabled=["${PLUGIN_OVERRIDE}"]}', "unknown"],
    ['plugins.enabled=["$PLUGIN_OVERRIDE"]', "unknown"],
    ['[plugins]\nenabled=["docs", "$PLUGIN_OVERRIDE"]', "on"],
    ['[plugins]\nenabled=["docs"]\ndisabled=["$PLUGIN_OVERRIDE", "docs"]', "off"],
  ]) {
    write(path.join(homes.grok, "config.toml"), `${text}\n`);
    const report = scanNativePlugins(homes);
    assert.deepEqual(report.plugins.map((p) => p.state), [expected], text);
    assert.doesNotMatch(JSON.stringify(report), /PLUGIN_OVERRIDE/);
  }
});

// Discovery reserves a path even if its first spelling is discarded as a duplicate name or has no usable name.
test("Grok Build does not reconsider a reserved directory through a later alias", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-alias-"));
  const root = path.join(homes.grok, "plugins");
  write(path.join(root, "archive", "plugin.json"), '{"name":"docs"}');
  for (const [alias, folder] of [["docs", "manual"], [".---", "notes"]]) {
    const stored = path.join(root, folder);
    write(path.join(stored, "commands", "review.md"), "Review the changes.\n");
    fs.symlinkSync(stored, path.join(root, alias), process.platform === "win32" ? "junction" : "dir");
  }
  write(path.join(homes.grok, "config.toml"), '[plugins]\nenabled=["manual", "notes"]\n');
  const { plugins } = scanNativePlugins(homes);
  assert.deepEqual(plugins.filter((p) => p.state === "on").map((p) => p.pluginId), []);
});

// Only directories can win a Grok name. Stale aliases sorted before the installation cannot shadow it.
test("Grok Build keeps an enabled plugin after a missing or looping link", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-stale-"));
  const root = path.join(homes.grok, "plugins");
  write(path.join(root, "manual", "plugin.json"), '{"name":"docs"}');
  write(path.join(homes.grok, "config.toml"), 'plugins.enabled = ["docs"]\n');
  for (const target of ["removed", "alias"]) {
    const link = path.join(root, "alias");
    fs.symlinkSync(path.join(root, target), link, process.platform === "win32" ? "junction" : "dir");
    const installed = scanNativePlugins(homes).plugins.find((p) => p.pluginId === "manual");
    assert.equal(installed?.state, "on", target);
    fs.unlinkSync(link);
  }
});

// Grok sorts by path bytes. A locale-based cutoff can hide the actual winner of a name collision.
test("Grok Build keeps the first copy in path order when the inventory reaches its entry limit", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-order-"));
  const root = path.join(homes.grok, "plugins");
  for (const folder of ["Zipped", "backup"]) write(path.join(root, folder, "plugin.json"), '{"name":"docs"}');
  for (let i = 0; i < 499; i++) write(path.join(root, `archive-${i}.zip`), "");
  write(path.join(homes.grok, "config.toml"), '[plugins]\nenabled=["docs"]\n');
  assert.deepEqual(scanNativePlugins(homes).plugins.filter((p) => p.state === "on").map((p) => p.pluginId), ["Zipped"]);
});

// A rejected manifest frees a name; a manifest Packdeck cannot read may still win that name in the terminal.
test("Grok Build distinguishes invalid manifest bytes and duplicate fields from an unverified earlier copy", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-grok-priority-"));
  const root = path.join(homes.grok, "plugins");
  const first = path.join(root, "archive", "plugin.json");
  write(path.join(root, "manual", "plugin.json"), '{"name":"docs"}');
  write(path.join(homes.grok, "config.toml"), '[plugins]\nenabled=["docs"]\n');
  const active = () => scanNativePlugins(homes).plugins.filter((p) => p.state === "on").map((p) => p.pluginId);
  for (const invalid of [
    '{"name":"old","n\\u0061me":"docs"}',
    '{"name":"docs","author":{"name":"a","name":"b"}}',
    '{"name":"docs","\\ud800":"ignored"}',
    '{"name":"docs","author":{"\\ud800":"ignored"}}',
    '{"name":"docs","description":"\\ud800"}',
    '{"name":"docs","mcpServers":{"example":"\\ud800"}}',
    '{"name":',
  ]) {
    write(first, invalid);
    assert.deepEqual(active(), ["manual"], invalid);
  }
  write(first, '{"name":"docs","custom":"a","custom":"b","ignored":"\\ud800"}');
  assert.deepEqual(active(), ["archive"]);
  fs.writeFileSync(first, Buffer.from('{"name":"docs","description":"caf\xe9"}', "latin1"));
  assert.deepEqual(active(), ["manual"]);
  write(first, JSON.stringify({ name: "docs", description: "Guide. ".repeat(40000) }));
  const report = scanNativePlugins(homes);
  assert.deepEqual(report.plugins.map((p) => p.state), ["unknown", "unknown"]);
  assert.match(report.plugins[1].stateDetail, /earlier/i);
  fs.unlinkSync(first);
  const outside = path.join(homes.grok, "shared");
  write(path.join(outside, "plugin.json"), '{"name":"docs","description":"outside content"}');
  fs.symlinkSync(outside, path.join(root, "archive", ".grok-plugin"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(active(), []);
  assert.doesNotMatch(JSON.stringify(scanNativePlugins(homes)), /outside content/);
  fs.rmSync(path.dirname(first), { recursive: true });
  fs.symlinkSync(outside, path.dirname(first), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(active(), []);
  assert.doesNotMatch(JSON.stringify(scanNativePlugins(homes)), /outside content/);
});
