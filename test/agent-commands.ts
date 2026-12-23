import fs from "node:fs";
import path from "node:path";
import type { CommandRunner, Homes } from "../src/types.ts";

export const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
export const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
};
export const edit = (file: string, change: (value: any) => void) => {
  const value = readJson(file);
  change(value);
  writeJson(file, value);
};
export const source = (folder: string) => ({ source: { source: "directory", path: folder } });

// The records Claude Code 2.1.356 and Codex 0.179.0 left in an offline scratch home: Claude Code notes the marketplace,
// the install and turns the plugin on. Its uninstall takes one scope's entry out of its list, marks a copy nothing uses,
// deletes what the plugin saved unless told to keep it, and lays settings.json out anew when that names the plugin.
// Codex replaces the version folder in its cache, and removes it with the plugin.
export function agents(homes: Homes, refused: { agent?: string }, sent: string[]): CommandRunner {
  return {
    run(agent, args) {
      sent.push(`${agent} ${args.slice(1, 3).map((arg) => (path.isAbsolute(arg) ? "<library>" : arg)).join(" ")}`);
      if (refused.agent === agent && args[1] !== "marketplace") return { code: 1, stdout: "", stderr: "disk full" };
      const library = path.join(homes.packdeck, "generated", "marketplace");
      const known = path.join(homes.claude, "plugins", "known_marketplaces.json");
      if (agent === "claude" && args[1] === "marketplace") writeJson(known, { packdeck: { ...source(library), installLocation: library } });
      if (agent === "claude" && args[1] === "install") {
        const [id, record] = [`${args[2]}@packdeck`, path.join(homes.claude, "plugins", "installed_plugins.json")];
        const copy = path.join(homes.claude, "plugins", "cache", "packdeck", args[2], "0.0.0");
        fs.cpSync(path.join(library, "plugins", args[2]), copy, { recursive: true });
        const plugins = fs.existsSync(record) ? readJson(record).plugins : {};
        writeJson(record, { version: 2, plugins: { ...plugins, [id]: [{ scope: "user", installPath: copy, version: "0.0.0" }] } });
        edit(path.join(homes.claude, "settings.json"), (settings) => { settings.enabledPlugins[id] = true; });
      }
      if (agent === "claude" && args[1] === "uninstall") {
        const [id, record, settings] = [args[2], path.join(homes.claude, "plugins", "installed_plugins.json"), path.join(homes.claude, "settings.json")];
        const scope = args[args.indexOf("--scope") + 1];
        const entries: { scope: string; installPath: string }[] = (fs.existsSync(record) ? readJson(record).plugins[id] : undefined) ?? [];
        const rest = entries.filter((entry) => entry.scope !== scope);
        if (rest.length === entries.length) return { code: 1, stdout: "", stderr: `✘ Failed to uninstall plugin "${id}": Plugin "${id}" not found in installed plugins` };
        edit(record, ({ plugins }) => { if (rest.length > 0) plugins[id] = rest; else delete plugins[id]; });
        if (rest.length === 0 && fs.existsSync(entries[0].installPath)) fs.writeFileSync(path.join(entries[0].installPath, ".orphaned_at"), "1798058300176");
        if (rest.length === 0 && !args.includes("--keep-data")) fs.rmSync(path.join(homes.claude, "plugins", "data", id.replace("@", "-")), { recursive: true, force: true });
        if (fs.existsSync(settings) && id in (readJson(settings).enabledPlugins ?? {})) edit(settings, ({ enabledPlugins }) => { delete enabledPlugins[id]; });
      }
      if (agent === "codex") {
        const slug = args[2].split("@")[0];
        const plugin = path.join(library, "plugins", slug);
        const cache = path.join(homes.codex, "plugins", "cache", "packdeck", slug);
        fs.rmSync(cache, { recursive: true, force: true });
        if (args[1] === "add") fs.cpSync(plugin, path.join(cache, readJson(path.join(plugin, ".codex-plugin", "plugin.json")).version), { recursive: true });
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}
