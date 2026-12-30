// Intent: Third-party plugins and the duplicate check read Antigravity's config.json the way agy does when one of its
// plugin entries has a value agy refuses. Which values those are, and what loads then, is what agy 1.6.4 did offline: the
// skills a new session offered from the same folders.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadedPlugins } from "../src/dedupe.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import type { Profile } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

// The text of an entry, what it asks for, and "refused" for each value that makes agy ignore every entry.
const ENTRIES = {
  absent: undefined,
  "{}": undefined,
  '{ "enabled": null }': undefined,
  '{ "enabled": true }': true,
  '{ "enabled": false }': false,
  '{ "enabled": false, "note": 5 }': false,
  '{ "Enabled": "no" }': undefined,
  true: "refused",
  false: "refused",
  null: "refused",
  '"off"': "refused",
  "0": "refused",
  "[]": "refused",
  '{ "enabled": "false" }': "refused",
  '{ "enabled": 0 }': "refused",
  '{ "enabled": [] }': "refused",
  '{ "enabled": {} }': "refused",
} as const;
type Entry = keyof typeof ENTRIES;

test("bounded check: one entry agy refuses in config.json makes the plugin list and the duplicate check ignore every entry, and otherwise each plugin follows its own, for every mix of three entries (4913 files)", (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-agy-config-"));
  // pd-daily loads by default and pd-weekly's own manifest starts it disabled. The third entry names no installed plugin.
  const profiles: Profile[] = [{ name: "Daily", on: true, members: [] }];
  const plugin = (name: string, manifest: object) => {
    const folder = path.join(homes.gemini, "plugins", name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "plugin.json"), JSON.stringify(manifest));
  };
  plugin("pd-daily", { version: "1.0.0" });
  plugin("pd-weekly", { version: "1.0.0", disabled: true });
  const kinds = Object.keys(ENTRIES) as Entry[];
  let checked = 0;
  for (const daily of kinds) for (const weekly of kinds) for (const gone of kinds) {
    const written = { "pd-daily": daily, "pd-weekly": weekly, "team-lint": gone };
    const text = `{ "plugins": { ${Object.entries(written).filter(([, entry]) => entry !== "absent").map(([id, entry]) => `"${id}": ${entry}`).join(", ")} } }`;
    fs.writeFileSync(path.join(homes.gemini, "config.json"), text);
    const refused = Object.entries(written).filter(([, entry]) => ENTRIES[entry] === "refused").map(([id]) => id);
    const ignored = refused.length > 0;
    const plugins = new Map(scanNativePlugins(homes, homes.packdeck).plugins.map((found) => [found.pluginId, found]));

    assert.equal(plugins.get("pd-daily")!.state, ignored || ENTRIES[daily] !== false ? "on" : "off", text);
    assert.equal(plugins.get("pd-weekly")!.state, !ignored && ENTRIES[weekly] === true ? "on" : "off", text);
    assert.equal(plugins.get("team-lint")?.state, gone === "absent" ? undefined : "off", text);
    if (ignored) {
      // Each ignored entry names the one to correct, which carries the warning.
      const because = `Antigravity ignores every entry in config.json plugins because of an invalid value for "${refused[0]}"${refused.length > 1 ? ` and ${refused.length - 1} more` : ""}`;
      for (const [id, entry] of Object.entries(written)) {
        if (entry === "absent") continue;
        const { warnings, stateDetail } = plugins.get(id)!;
        assert.equal(warnings.some((warning) => warning.startsWith("Invalid value in config.json plugins.")), refused.includes(id), text);
        if (id !== "team-lint") assert.ok(stateDetail.endsWith(because), `${text}: ${stateDetail}`);
      }
    }
    const loaded = loadedPlugins(homes.packdeck, homes, profiles).plugins.filter(({ harness }) => harness === "antigravity").map(({ slug }) => slug);
    assert.equal(loaded.includes("pd-daily"), ignored || ENTRIES[daily] !== false, `duplicate check: ${text}`);
    checked++;
  }
  assert.equal(checked, 4913);
});

const folderCases = ["absent", "readable", "closed", "outside link", "unresolvable link", "dangling link"] as const;
const cannotDenyTraversal = readsEverything || (process.platform === "win32" && "Windows permits lookup through a folder that denies listing");
for (const folder of folderCases) {
  test(`bounded check: folderless Antigravity entries when plugin lookup is ${folder}`, {
    skip: (folder === "closed" && readsEverything) || (folder === "unresolvable link" && cannotDenyTraversal),
  }, (t) => {
    const root = scratchFolder(t, "packdeck-agy-folderless-");
    const homes = defaultHomes(root);
    const pluginsDir = path.join(homes.gemini, "plugins");
    const settings = path.join(homes.gemini, "config.json");
    fs.mkdirSync(homes.gemini, { recursive: true });
    if (folder !== "absent") fs.mkdirSync(pluginsDir);
    let reopen: (() => void) | undefined;
    if (folder === "outside link" || folder === "dangling link") {
      const outside = path.join(root, "not-in-plugins");
      if (folder === "outside link") {
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, "plugin.json"), '{ "version": "1.0.0" }');
      }
      fs.symlinkSync(outside, path.join(pluginsDir, "team-lint"), process.platform === "win32" ? "junction" : "dir");
    } else if (folder === "unresolvable link") {
      const locked = path.join(root, "locked");
      const target = path.join(locked, "team-lint");
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "plugin.json"), '{ "version": "1.0.0" }');
      fs.symlinkSync(target, path.join(pluginsDir, "team-lint"), "dir");
      reopen = denyRead(locked);
    } else if (folder === "closed") {
      reopen = denyRead(pluginsDir);
    }
    const kinds = Object.keys(ENTRIES) as Entry[];
    const otherEntries = ['{ "enabled": true }', "false"] as const;
    const unchecked = folder === "closed" || folder === "outside link" || folder === "unresolvable link";
    try {
      for (const entry of kinds) for (const otherEntry of otherEntries) {
        const otherRefused = otherEntry === "false";
        const text = `{ "plugins": { ${entry === "absent" ? "" : `"team-lint": ${entry}, `}"team-other": ${otherEntry} } }`;
        fs.writeFileSync(settings, text);
        const report = scanNativePlugins(homes, homes.packdeck);
        const found = report.plugins.find(({ pluginId }) => pluginId === "team-lint");
        const other = report.plugins.find(({ pluginId }) => pluginId === "team-other");
        const label = `${folder}: ${text}`;
        assert.equal(report.summary.on, 0, label);
        assert.equal(other?.state, folder === "closed" ? "unknown" : "off", label);
        if (folder === "outside link") assert.ok(report.warnings.includes("Antigravity: skipped plugin symlink outside plugins/: team-lint"), label);
        if (folder === "unresolvable link") assert.ok(report.warnings.includes("Antigravity: could not resolve plugin folder: team-lint"), label);
        if (folder === "dangling link") assert.deepEqual(report.warnings, [], label);
        if (entry === "absent") {
          assert.equal(found, undefined, label);
          continue;
        }

        assert.ok(found, label);
        const setting = ENTRIES[entry];
        const ignored = setting === "refused" || otherRefused;
        const effectiveSetting = ignored ? undefined : setting;
        const culprit = setting === "refused" ? "team-lint" : "team-other";
        assert.equal(found.state, unchecked && effectiveSetting !== false ? "unknown" : "off", label);
        assert.equal(found.installationUnknown, unchecked ? true : undefined, label);
        assert.equal(found.installPath, null, label);
        assert.equal(found.warnings.includes("Listed in config.json plugins without a folder in plugins/"), !unchecked, label);
        if (effectiveSetting === false) assert.equal(found.stateDetail, "Disabled in config.json plugins", label);
        else if (!unchecked) assert.equal(found.stateDetail, "No matching folder in plugins/", label);
        else if (ignored) assert.match(found.stateDetail, new RegExp(`ignores every entry.*"${culprit}"`), label);
        else assert.equal(found.stateDetail, folder === "closed" ? "Could not check plugins folder" : "Could not check this plugin folder", label);
      }
    } finally {
      reopen?.();
    }
  });
}
