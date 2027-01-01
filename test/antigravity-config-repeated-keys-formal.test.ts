// agy 1.6.6 treats repeated plugin settings differently from repeated unknown fields. The file fixtures must
// preserve duplicate keys and their original escapes, which a round trip through JSON.stringify would lose.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadedPlugins } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { computeLoadout } from "../src/loadout.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { collectingSettingsErrors, loadState, saveState } from "../src/store.ts";
import type { Profile } from "../src/types.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const ENTRIES = {
  absent: { kind: "ok", desired: undefined },
  enabled: { kind: "ok", desired: true },
  disabled: { kind: "ok", desired: false },
  "repeat-id": { kind: "repeat-id", desired: undefined },
  "repeat-id-escaped": { kind: "repeat-id", desired: undefined },
  "repeat-id-first-false": { kind: "repeat-id", desired: undefined },
  "repeat-enabled": { kind: "repeat-enabled", desired: undefined },
  "repeat-enabled-escaped": { kind: "repeat-enabled", desired: undefined },
  "repeat-unknown": { kind: "ok", desired: false },
  "repeat-nested-enabled": { kind: "ok", desired: false },
  "refused-false": { kind: "refused", desired: undefined },
} as const;
type Entry = keyof typeof ENTRIES;

function escapeFirst(value: string): string {
  return `\\u${value.charCodeAt(0).toString(16).padStart(4, "0")}${value.slice(1)}`;
}

function renderEntry(id: string, entry: Entry): string[] {
  switch (entry) {
    case "absent": return [];
    case "enabled": return [`"${id}": { "enabled": true }`];
    case "disabled": return [`"${id}": { "enabled": false }`];
    case "repeat-id": return [`"${id}": { "enabled": true }`, `"${id}": { "enabled": false }`];
    case "repeat-id-escaped": return [`"${id}": { "enabled": true }`, `"${escapeFirst(id)}": { "enabled": false }`];
    case "repeat-id-first-false": return [`"${id}": false`, `"${id}": { "enabled": false }`];
    case "repeat-enabled": return [`"${id}": { "enabled": true, "enabled": false }`];
    case "repeat-enabled-escaped": return [`"${id}": { "en\\u0061bled": true, "enabled": false }`];
    case "repeat-unknown": return [`"${id}": { "enabled": false, "note": 1, "note": 2 }`];
    case "repeat-nested-enabled": return [`"${id}": { "enabled": false, "note": { "enabled": true, "enabled": false } }`];
    case "refused-false": return [`"${id}": false`];
  }
}

function setupPlugin(homes: ReturnType<typeof defaultHomes>, name: string, manifest: object): void {
  const folder = path.join(homes.gemini, "plugins", name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "plugin.json"), JSON.stringify(manifest));
}

function loadedAntigravity(homes: ReturnType<typeof defaultHomes>, profiles: Profile[], inLibrary: boolean): string[] {
  const read = () => loadedPlugins(homes.packdeck, homes, profiles).plugins
    .filter(({ harness }) => harness === "antigravity")
    .map(({ slug }) => slug);
  return inLibrary ? collectingSettingsErrors({ errors: new Map(), closed: [] }, read) : read();
}

test("bounded check: repeated plugin IDs and repeated enabled keys ignore every entry, while repeated unknown keys stay accepted (1331 files)", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-agy-repeat-"));
  const profiles: Profile[] = [{ name: "Daily", on: true, members: [] }];
  setupPlugin(homes, "pd-daily", { version: "1.0.0" });
  setupPlugin(homes, "pd-weekly", { version: "1.0.0", disabled: true });
  const kinds = Object.keys(ENTRIES) as Entry[];
  let checked = 0;
  for (const daily of kinds) for (const weekly of kinds) for (const gone of kinds) {
    const written = { "pd-daily": daily, "pd-weekly": weekly, "team-lint": gone };
    const members = Object.entries(written).flatMap(([id, entry]) => renderEntry(id, entry));
    const text = `{ "plugins": { ${members.join(", ")} } }`;
    fs.writeFileSync(path.join(homes.gemini, "config.json"), text);

    const refused = Object.entries(written).filter(([, entry]) => ENTRIES[entry].kind === "refused").map(([id]) => id);
    const repeatIds = Object.entries(written).filter(([, entry]) => ENTRIES[entry].kind === "repeat-id").map(([id]) => id);
    const repeatEnabled = Object.entries(written).filter(([, entry]) => ENTRIES[entry].kind === "repeat-enabled").map(([id]) => id);
    const ignored = refused.length > 0 || repeatIds.length > 0 || repeatEnabled.length > 0;

    const report = scanNativePlugins(homes, homes.packdeck);
    const plugins = new Map(report.plugins.map((found) => [found.pluginId, found]));
    assert.equal(report.incomplete, undefined, text);
    assert.equal(plugins.get("pd-daily")!.state, ignored || ENTRIES[daily].desired !== false ? "on" : "off", text);
    assert.equal(plugins.get("pd-weekly")!.state, !ignored && ENTRIES[weekly].desired === true ? "on" : "off", text);
    if (gone !== "absent" && ignored) assert.equal(plugins.get("team-lint")!.state, "off", text);

    const parts: string[] = [];
    if (refused.length > 0) parts.push(`an invalid value for "${refused[0]}"${refused.length > 1 ? ` and ${refused.length - 1} more` : ""}`);
    const repeatLabels = [
      ...repeatIds.map((id) => `"${id}"`),
      ...repeatEnabled.map((id) => `"enabled" in "${id}"`),
    ];
    if (repeatLabels.length > 0) parts.push(`a repeated key (${repeatLabels[0]}${repeatLabels.length > 1 ? ` and ${repeatLabels.length - 1} more` : ""})`);
    const because = `Antigravity ignores every entry in config.json plugins because of ${parts.join(" and ")}`;

    for (const [id, entry] of Object.entries(written)) {
      if (entry === "absent") continue;
      const { warnings, stateDetail } = plugins.get(id)!;
      assert.equal(warnings.some((w) => w.startsWith("Invalid value in config.json plugins.")), refused.includes(id), text);
      assert.equal(warnings.some((w) => w.startsWith("Repeated key in config.json plugins.")), repeatIds.includes(id), text);
      assert.equal(warnings.some((w) => w.startsWith('Repeated "enabled" key in config.json plugins.')), repeatEnabled.includes(id), text);
      if (ignored && id !== "team-lint") assert.ok(stateDetail.endsWith(because), `${text}: ${stateDetail}`);
    }

    const expectedDaily = ignored || ENTRIES[daily].desired !== false;
    assert.equal(loadedAntigravity(homes, profiles, false).includes("pd-daily"), expectedDaily, `dedupe direct: ${text}`);
    assert.equal(loadedAntigravity(homes, profiles, true).includes("pd-daily"), expectedDaily, `dedupe library: ${text}`);
    checked++;
  }
  assert.equal(checked, 1331);
});

test("repeated plugins key at the root ignores every entry and warns without marking the scan incomplete", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-agy-repeat-plugins-"));
  const profiles: Profile[] = [{ name: "Daily", on: true, members: [] }];
  setupPlugin(homes, "pd-daily", { version: "1.0.0" });
  setupPlugin(homes, "pd-weekly", { version: "1.0.0", disabled: true });
  const switched = '"pd-daily":{"enabled":false},"pd-weekly":{"enabled":true}';
  const files = [
    `{"plugins":{},"plugins":{${switched}}}`,
    `{"plugins":{${switched}},"plugins":{}}`,
    `{"plugins":{"ghost":false},"plugins":{${switched}}}`,
    `{"plugins":null,"plugins":{${switched}}}`,
    `{"plugins":{${switched}},"plugins":null}`,
    `{"plugins":{${switched}},"plugins":false}`,
    `{"\\u0070lugins":{},"plugins":{${switched}}}`,
    `\uFEFF{"plugins":{},"plugins":{${switched}}}`,
    `{"plugins":{},"plugins":{"ghost":{"enabled":false},"refused":false,${switched}}}`,
  ];
  for (const text of files) {
    fs.writeFileSync(path.join(homes.gemini, "config.json"), text);
    const report = scanNativePlugins(homes, homes.packdeck);
    const plugins = new Map(report.plugins.map((found) => [found.pluginId, found]));
    assert.equal(report.incomplete, undefined, text);
    assert.ok(report.warnings.some((w) => w.includes('repeats "plugins"')), text);
    assert.deepEqual([...plugins.keys()].sort(), ["pd-daily", "pd-weekly"], `an ignored entry lists no plugin: ${text}`);
    assert.equal(plugins.get("pd-daily")!.state, "on", text);
    assert.ok(plugins.get("pd-daily")!.stateDetail.endsWith('Antigravity ignores every entry in config.json plugins because of a repeated key ("plugins")'), text);
    assert.equal(plugins.get("pd-weekly")!.state, "off", text);
    assert.ok(plugins.get("pd-weekly")!.stateDetail.endsWith('Antigravity ignores every entry in config.json plugins because of a repeated key ("plugins")'), text);
    assert.equal(loadedAntigravity(homes, profiles, false).includes("pd-daily"), true, text);
    assert.equal(loadedAntigravity(homes, profiles, true).includes("pd-daily"), true, text);
  }
});

test("repeated unrelated keys, distinct cases, separate objects, and key-like strings stay accepted, while special keys repeated inside plugins are ignored", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-agy-repeat-scope-"));
  const profiles: Profile[] = [{ name: "Daily", on: true, members: [] }];
  setupPlugin(homes, "pd-daily", { version: "1.0.0" });
  setupPlugin(homes, "pd-weekly", { version: "1.0.0", disabled: true });
  const switched = '"plugins":{"pd-daily":{"enabled":false},"pd-weekly":{"enabled":true}}';
  const accepted = [
    `{"note":1,"note":2,${switched}}`,
    `{"userSettings":{"permissionPreset":"ask"},${switched}}`,
    `{"userSettings":{"other":1,"other":2},${switched}}`,
    `{"userSettings":{"plugins":{},"plugins":{}},${switched}}`,
    `{"permissionPreset":"ask","permissionPreset":"ask",${switched}}`,
    `\uFEFF{"note":1,"note":2,${switched}}`,
    `{"note":{"x":1,"x":2},${switched}}`,
    `{"note":[{"x":1,"x":2}],${switched}}`,
    `{"note":{"enabled":true,"enabled":false},${switched}}`,
    `{"note":{"plugins":{},"plugins":{}},${switched}}`,
    `{"n\\u006fte":1,"note":2,${switched}}`,
    `{"note":1,"Note":2,${switched}}`,
    `{"Plugins":{},${switched}}`,
    `{"plugins":{"pd-daily":{"enabled":false},"Pd-daily":{"enabled":true},"pd-weekly":{"enabled":true}}}`,
    `{"plugins":{"pd-daily":{"enabled":false,"Enabled":true},"pd-weekly":{"enabled":true}}}`,
    `{"note":[{"x":1},{"x":2}],${switched}}`,
    `{"note":"{\\"x\\": 1, \\"x\\": 2}",${switched}}`,
    `{"__proto__":1,"__proto__":2,${switched}}`,
    `{"constructor":1,"constructor":2,${switched}}`,
    `{"hasOwnProperty":1,"hasOwnProperty":2,${switched}}`,
    `{"":1,"":2,${switched}}`,
    `{"plugins":{"plugins":{"enabled":false},"pd-daily":{"enabled":false},"pd-weekly":{"enabled":true}}}`,
    `{"pd-daily":1,${switched}}`,
  ];
  for (const text of accepted) {
    fs.writeFileSync(path.join(homes.gemini, "config.json"), text);
    const report = scanNativePlugins(homes, homes.packdeck);
    const plugins = new Map(report.plugins.map((found) => [found.pluginId, found]));
    assert.deepEqual(report.warnings, [], text);
    assert.equal(plugins.get("pd-daily")!.state, "off", text);
    assert.equal(plugins.get("pd-weekly")!.state, "on", text);
    assert.equal(loadedAntigravity(homes, profiles, false).includes("pd-daily"), false, text);
    assert.equal(loadedAntigravity(homes, profiles, true).includes("pd-daily"), false, text);
  }

  for (const [extra, field] of [
    ['"userSettings":{},"userSettings":{}', "userSettings"],
    ['"user\\u0053ettings":{},"userSettings":{"permissionPreset":"ask"}', "userSettings"],
    ['"userSettings":{"permissionPreset":"ask","permissionPreset":"ask"}', "userSettings.permissionPreset"],
    ['"userSettings":{"permissionPreset":"ask","permission\\u0050reset":"ask"}', "userSettings.permissionPreset"],
  ]) {
    for (const text of [`{${extra},${switched}}`, `{${switched},${extra}}`]) {
      fs.writeFileSync(path.join(homes.gemini, "config.json"), text);
      const report = scanNativePlugins(homes, homes.packdeck);
      const plugins = new Map(report.plugins.map((found) => [found.pluginId, found]));
      assert.equal(report.incomplete, undefined, text);
      assert.ok(report.warnings.some((w) => w.includes(`repeats "${field}"`)), text);
      assert.equal(plugins.get("pd-daily")!.state, "on", text);
      assert.equal(plugins.get("pd-weekly")!.state, "off", text);
      assert.ok(plugins.get("pd-daily")!.stateDetail.includes(`a repeated key ("${field}")`), text);
      assert.equal(loadedAntigravity(homes, profiles, false).includes("pd-daily"), true, text);
      assert.equal(loadedAntigravity(homes, profiles, true).includes("pd-daily"), true, text);
    }
  }

  const ignored = [
    `{"plugins":{"__proto__":{},"__proto__":{},"pd-daily":{"enabled":false},"pd-weekly":{"enabled":true}}}`,
    `{"plugins":{"constructor":{},"constructor":{},"pd-daily":{"enabled":false},"pd-weekly":{"enabled":true}}}`,
    `{"plugins":{"hasOwnProperty":{},"hasOwnProperty":{},"pd-daily":{"enabled":false},"pd-weekly":{"enabled":true}}}`,
    `{"plugins":{"":{},"":{},"pd-daily":{"enabled":false},"pd-weekly":{"enabled":true}}}`,
    `{"plugins":{"__proto__":{"enabled":true,"enabled":false},"pd-daily":{"enabled":false},"pd-weekly":{"enabled":true}}}`,
  ];
  for (const text of ignored) {
    fs.writeFileSync(path.join(homes.gemini, "config.json"), text);
    const report = scanNativePlugins(homes, homes.packdeck);
    const plugins = new Map(report.plugins.map((found) => [found.pluginId, found]));
    assert.equal(plugins.get("pd-daily")!.state, "on", text);
    assert.equal(plugins.get("pd-weekly")!.state, "off", text);
    assert.equal(loadedAntigravity(homes, profiles, false).includes("pd-daily"), true, text);
    assert.equal(loadedAntigravity(homes, profiles, true).includes("pd-daily"), true, text);
  }
});

test("the Hooks audit for an unapproved Antigravity copy follows repeated keys inside and outside library mode", (t) => {
  const root = scratchFolder(t, "packdeck-agy-repeat-hooks-");
  const bin = path.join(root, "bin");
  for (const name of ["sh", "node", "echo", "true"]) writeExecutableStandIn(bin, name);
  t.after(scopeExecutableSearch(bin));
  const home = path.join(root, "home");
  const homes = defaultHomes(home);
  for (const agent of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(agent, { recursive: true });
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o755 });
  };
  const guard = "process.exit(0);\n";
  const pack = path.join(root, "guard-pack");
  write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard-pack", version: "1.0.0" }));
  write(path.join(pack, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/guard.mjs"' }] }] } }));
  write(path.join(pack, "guard.mjs"), guard);
  const own = path.join(home, "guard.mjs");
  write(own, guard);

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const panel = createPanelRequests(engine);
  panel["packdeck.add"]({ source: pack, folders: [] });
  const [part] = panel["packdeck.hooks.list"]({ sourceKind: "library" });
  panel["packdeck.part.allow"]({ id: part.id, hash: part.approvalHash! });
  panel["packdeck.profile.create"]({ name: "Work" });
  panel["packdeck.profile.add"]({ name: "Work", pack: part.packId! });
  panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
  panel["packdeck.part.deny"]({ id: part.id });
  panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
  panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
  write(path.join(homes.gemini, "hooks.json"), JSON.stringify({ guard: { enabled: true, PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: `node "${own}"` }] }] } }));

  const cases: Array<[string, boolean]> = [
    ['{"plugins":{"pd-work":{"enabled":true},"pd-work":{"enabled":false}}}', true],
    ['{"plugins":{"pd-work":false,"pd-work":{"enabled":false}}}', true],
    ['{"plugins":{"pd-work":{"enabled":true,"enabled":false}}}', true],
    ['{"plugins":{"pd-work":{"en\\u0061bled":true,"enabled":false}}}', true],
    ['{"plugins":{},"plugins":{"pd-work":{"enabled":false}}}', true],
    ['{"userSettings":{},"userSettings":{},"plugins":{"pd-work":{"enabled":false}}}', true],
    ['{"userSettings":{"permissionPreset":"ask","permissionPreset":"ask"},"plugins":{"pd-work":{"enabled":false}}}', true],
    ['\uFEFF{"plugins":{"pd-work":{"enabled":true,"enabled":false}}}', true],
    ['\uFEFF{"note":1,"note":2,"plugins":{"pd-work":{"enabled":false}}}', false],
    ['{"note":1,"note":2,"plugins":{"pd-work":{"enabled":false}}}', false],
    ['{"plugins":{"pd-work":{"enabled":false,"note":1,"note":2}}}', false],
    ['{"plugins":{"pd-work":{"enabled":false}}}', false],
  ];
  for (const [text, runs] of cases) {
    fs.writeFileSync(path.join(homes.gemini, "config.json"), text);
    const direct = engine.hooks({ sourceKind: "installed" }).filter((h) => h.duplicateStatus.status === "active-duplicate");
    const snap = panel["packdeck.snapshot"]().hooks.filter((h) => h.sourceKind === "installed" && h.duplicateStatus.status === "active-duplicate");
    const dedupe = engine.dedupe().activeDuplicates.some((entry) => entry.harness === "antigravity");
    assert.equal(direct.length > 0, runs, `direct hooks: ${text}`);
    assert.equal(snap.length > 0, runs, `snapshot hooks: ${text}`);
    assert.equal(dedupe, runs, `dedupe: ${text}`);
    const loadout = computeLoadout(homes, homes.packdeck);
    const installed = loadout.agents.find(({ harness }) => harness === "antigravity")!.entries
      .filter(({ sourceLabel }) => sourceLabel === "gemini/plugins/pd-work/hooks.json");
    assert.deepEqual(installed.map(({ activeOnSession }) => activeOnSession), [runs], `Loadout: ${text}`);
    assert.equal(loadout.warnings.some((w) => w.path === path.join(homes.gemini, "config.json") && w.message.includes("ignores every entry")), runs, `Loadout warning: ${text}`);
  }

  const repeated = '"plugins":{"pd-work":{"enabled":true,"enabled":false}}';
  const malformed = [`{/* comment */${repeated}}`, `{${repeated},}`, '\uFEFF\uFEFF{"plugins":{"pd-work":{"enabled":false}}}'];
  for (const text of malformed) {
    fs.writeFileSync(path.join(homes.gemini, "config.json"), text);
    const report = scanNativePlugins(homes, homes.packdeck);
    assert.equal(report.incomplete, true, text);
    assert.ok(report.warnings.some((warning) => warning.includes("Invalid JSON in config.json")), text);
    assert.equal(report.plugins.find((p) => p.id === "antigravity:pd-work")!.state, "unknown", text);
    assert.ok(engine.dedupe().activeDuplicates.some((entry) => entry.harness === "antigravity"), text);
    assert.match(panel["packdeck.snapshot"]().settingsError ?? "", /config\.json could not be read: invalid JSON/, text);
  }
  fs.writeFileSync(path.join(homes.gemini, "config.json"), "{}");

  // A copy in a second Antigravity home recorded in state.agentHomes.gemini is skipped by loadedPlugins,
  // so only the audited-copy branch in src/hooks.ts checks repeated keys in that home's config.json.
  const secondGemini = path.join(root, "second-gemini");
  const secondCopy = path.join(secondGemini, "plugins", "pd-work");
  fs.cpSync(copy, secondCopy, { recursive: true });
  fs.rmSync(copy, { recursive: true, force: true });
  const state = loadState(homes.packdeck);
  saveState(homes.packdeck, { ...state, agentHomes: { ...state.agentHomes, gemini: [secondGemini] } });
  for (const [text, runs] of cases) {
    write(path.join(secondGemini, "config.json"), text);
    const directLib = engine.hooks({ sourceKind: "library" }).filter((h) => h.duplicateStatus.status === "active-duplicate");
    const snapLib = panel["packdeck.snapshot"]().hooks.filter((h) => h.sourceKind === "library" && h.duplicateStatus.status === "active-duplicate");
    assert.equal(directLib.length > 0, runs, `audited direct library hooks: ${text}`);
    assert.equal(snapLib.length > 0, runs, `audited snapshot library hooks: ${text}`);
  }
  for (const text of malformed) {
    write(path.join(secondGemini, "config.json"), text);
    assert.ok(engine.hooks({ sourceKind: "library" }).some((hook) => hook.duplicateStatus.status === "active-duplicate"), text);
    assert.match(panel["packdeck.snapshot"]().settingsError ?? "", /config\.json could not be read: invalid JSON/, text);
  }
});
