// The Grok Build desktop app loads the Claude Code plugins that ~/.claude/settings.json turns on from the copy Claude
// Code saved at install, the installPath in installed_plugins.json, so a profile reaches it through that copy and not
// through Packdeck's generated folder. Claude Code itself reads the generated folder in place, so the saved copy keeps
// what it held until the plugin is uninstalled and installed again: /reload-plugins, plugin update, a marketplace update,
// disable and enable, and a second install all leave it (Claude Code 2.1.358).
import fs from "node:fs";
import path from "node:path";

import { isPluginSlug, pluginSlug } from "./paths.ts";
import { holdsSkill } from "./skill-folder.ts";
import type { Profile, SavedCopy } from "./types.ts";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

// The app reads these as strict JSON, so a file it cannot parse loads nothing there either.
function json(file: string): Record<string, unknown> {
  try { return record(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return {}; }
}

function hasSkillFile(folder: string): boolean {
  try { return fs.statSync(path.join(folder, "SKILL.md")).isFile(); } catch { return false; }
}

function folders(dir: string): string[] {
  try { return fs.readdirSync(dir); } catch { return []; }
}

// The skill folders a plugin holds for Claude Code: the app reads the folders the manifest lists, not the ones Packdeck
// keeps beside them for another agent.
function pluginSkills(root: string): string[] {
  const listed = json(path.join(root, ".claude-plugin", "plugin.json")).skills;
  const entries = typeof listed === "string" ? [listed] : Array.isArray(listed) ? listed : ["skills"];
  const names = entries.flatMap((entry) => {
    if (typeof entry !== "string") return [];
    const dir = path.resolve(root, entry);
    if (!dir.startsWith(path.resolve(root) + path.sep)) return [];
    return folders(dir).filter((name) => hasSkillFile(path.join(dir, name)));
  });
  return [...new Set(names)].sort();
}

// The profile plugins the desktop app loads from Claude Code's saved copies now.
export function savedProfileCopies(userHome: string, library: string, profiles: Pick<Profile, "name">[]): SavedCopy[] {
  const claude = path.join(userHome, ".claude");
  const enabled = record(json(path.join(claude, "settings.json")).enabledPlugins);
  const installed = record(json(path.join(claude, "plugins", "installed_plugins.json")).plugins);
  return Object.keys(enabled).sort().flatMap((id) => {
    // The id goes into commands a person pastes into a shell, so all of it has to be a plugin name Packdeck writes.
    const slug = id.slice(0, id.indexOf("@"));
    if (enabled[id] !== true || id !== `${slug}@packdeck` || !isPluginSlug(slug)) return [];
    const entries = Array.isArray(installed[id]) ? installed[id] as unknown[] : [];
    const root = entries.map(record).find((entry) => entry.scope === "user")?.installPath;
    if (typeof root !== "string" || !path.isAbsolute(root)) return [];
    const skills = pluginSkills(root);
    const generated = path.join(library, "generated", "marketplace", "plugins", slug);
    const current = pluginSkills(generated);
    const behind = skills.filter((skill) => !holdsSkill(current, skill));
    // A profile that is gone has no plugin to install again.
    const commands = [`claude plugin uninstall ${id} --scope user --keep-data`, ...(fs.existsSync(generated) ? [`claude plugin install ${id} --scope user`] : [])];
    return [{
      profile: profiles.find((profile) => pluginSlug(profile.name) === slug)?.name ?? slug,
      skills, behind, refresh: behind.length ? commands : [],
    }];
  });
}
