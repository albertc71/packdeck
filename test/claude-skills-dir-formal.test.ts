import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// Intent (PACK-1246): An enabledPlugins entry supplies state without hiding the matching Claude skills-dir plugin's path and parts or creating a false catalog warning.
test("bounded check: Claude plugin settings retain skills-dir records and distinguish genuinely unmatched entries", (t) => {
  const root = scratchFolder(t, "packdeck-claude-skills-dir-");
  const pluginId = "review-tools@skills-dir";
  const missingWarning = "Listed in settings.json enabledPlugins without an installed_plugins.json entry";
  const settings = [
    { name: "omitted", value: undefined, state: "unknown", detail: "Installed without an explicit enabledPlugins entry", warnings: [] },
    { name: "enabled", value: true, state: "on", detail: "Enabled in settings.json enabledPlugins", warnings: [] },
    { name: "disabled", value: false, state: "off", detail: "Disabled in settings.json enabledPlugins", warnings: [] },
    { name: "invalid", value: "false", state: "unknown", detail: "Unrecognized enabledPlugins value", warnings: ["Non-boolean value in settings.json enabledPlugins"] },
  ];

  for (const setting of settings) {
    for (const folder of ["missing", "manifest-name", "folder-name"] as const) {
      for (const catalog of [false, true]) {
        const context = `${setting.name}-${folder}-${catalog ? "catalog" : "no-catalog"}`;
        const homes = defaultHomes(path.join(root, context));
        const localPath = path.join(homes.claude, "skills", folder === "manifest-name" ? "review-tools-local" : "review-tools");
        const catalogPath = path.join(homes.claude, "plugins", "cache", "skills-dir", "review-tools", "1.2.0");
        write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { [pluginId]: setting.value } }));
        if (folder !== "missing") {
          const manifest = { version: "1.2.0", ...(folder === "manifest-name" ? { name: "review-tools" } : {}) };
          write(path.join(localPath, ".claude-plugin", "plugin.json"), JSON.stringify(manifest));
          write(path.join(localPath, "skills", "review-changes", "SKILL.md"), "---\nname: review-changes\ndescription: Review a change before it is shared.\n---\nCheck the diff for unintended changes.\n");
        }
        if (catalog) {
          write(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
            version: 2, plugins: { [pluginId]: [{ scope: "user", installPath: catalogPath, version: "1.2.0" }] },
          }));
          write(path.join(catalogPath, ".claude-plugin", "plugin.json"), '{"name":"review-tools","version":"1.2.0"}');
          write(path.join(catalogPath, "skills", "review-release", "SKILL.md"), "---\nname: review-release\ndescription: Review the release diff.\n---\nCheck release notes against the changes.\n");
        }

        const report = scanNativePlugins(homes);
        const records = report.plugins.map(({ id, source, installPath, parts, state, stateDetail, warnings }) => ({
          id, source, installPath, skills: parts.skills, state, stateDetail, warnings,
        }));
        if (folder === "missing" && !catalog && setting.value === undefined) {
          assert.deepEqual(records, [], context);
          continue;
        }
        const local = folder !== "missing" && !catalog;
        const presentByDefault = local && setting.value === undefined;
        assert.deepEqual(records, [{
          id: `claude:${pluginId}`,
          source: catalog ? "installed_plugins.json" : local ? "skills-dir" : "settings.json",
          installPath: catalog ? catalogPath : local ? localPath : null,
          skills: catalog ? ["review-release"] : local ? ["review-changes"] : [],
          state: presentByDefault ? "on" : setting.state,
          stateDetail: presentByDefault ? "Enabled by presence in ~/.claude/skills" : setting.detail,
          warnings: !catalog && !local ? [missingWarning, ...setting.warnings] : setting.warnings,
        }], context);
      }
    }
  }
});
