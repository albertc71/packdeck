// The Grok Build desktop app loads the Claude Code plugins that ~/.claude/settings.json turns on from the copy Claude
// Code saved at install, the installPath in installed_plugins.json, so a profile reaches it through that copy and not
// through Packdeck's generated folder. Claude Code itself reads the generated folder in place, so the saved copy keeps
// what it held until the plugin is uninstalled and installed again: /reload-plugins, plugin update, a marketplace update,
// disable and enable, and a second install all leave it (Claude Code 2.1.358).
import fs from "node:fs";
import path from "node:path";

import { whileShowing } from "./closed-folders.ts";
import { frontMatterText, SKILL_MD_BYTES } from "./front-matter.ts";
import { absentAgents } from "./harnesses.ts";
import { agentName } from "./harness-registry.ts";
import { isPluginSlug, pluginSlug, resolveHarnessHomes } from "./paths.ts";
import { holdsSkill, skillNamesIn } from "./skill-folder.ts";
import type { Homes, Profile, SavedCopy } from "./types.ts";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

// The app reads these as strict JSON, so a file it cannot parse loads nothing there either.
function json(file: string): Record<string, unknown> {
  try { return record(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return {}; }
}

function hasSkillFile(folder: string): boolean {
  try { return fs.statSync(path.join(folder, "SKILL.md")).isFile(); } catch { return false; }
}

function declaredSkillName(folder: string): string | null {
  try {
    const file = path.join(folder, "SKILL.md");
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > SKILL_MD_BYTES) return null;
    return frontMatterText(fs.readFileSync(file, "utf8"), "name");
  } catch {
    return null;
  }
}

function folders(dir: string): string[] {
  try { return fs.readdirSync(dir); } catch { return []; }
}

// The skill folders a plugin holds for Claude Code: the app reads the folders the manifest lists, not the ones Packdeck
// keeps beside them for another agent.
function pluginSkills(root: string, readNames = false): { skills: string[]; names: Record<string, string> } {
  const listed = json(path.join(root, ".claude-plugin", "plugin.json")).skills;
  const entries = typeof listed === "string" ? [listed] : Array.isArray(listed) ? listed : ["skills"];
  const names: Record<string, string> = {};
  const found: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const dir = path.resolve(root, entry);
    if (!dir.startsWith(path.resolve(root) + path.sep)) continue;
    for (const folder of folders(dir)) {
      const skillDir = path.join(dir, folder);
      if (!hasSkillFile(skillDir)) continue;
      found.push(folder);
      if (readNames && !(folder in names)) {
        const declared = declaredSkillName(skillDir);
        if (declared && declared !== folder) names[folder] = declared;
      }
    }
  }
  return { skills: [...new Set(found)].sort(), names };
}

export function desktopSavedCopies(home: string, homes: Homes, profiles: Pick<Profile, "name">[]): SavedCopy[] {
  return whileShowing(() => absentAgents(homes)).has("cursor") || homes.inactiveAgents?.includes("cursor")
    ? [] : savedProfileCopies(resolveHarnessHomes(homes).userHome, home, profiles);
}

export function savedCopySkillNames(copy: Pick<SavedCopy, "names">, folders: string[], known: string[]): string[] {
  return [...new Set(folders.flatMap((folder) => {
    const declared = copy.names?.[folder];
    return declared ? [declared] : skillNamesIn([folder], known);
  }))];
}

// Claude Code's own switch and Packdeck's plugin leave the saved copy as it was, so an action that leaves a copy behind
// names the commands that renew it. busy: an agent command may still be running, and these write the files of Claude Code.
export function renewSavedCopyEffects(copy: SavedCopy, names: string[], { reader = agentName("cursor"), busy = false } = {}): string[] {
  return names.length && copy.refresh.length
    ? [`${reader} still loads ${names.join(", ")} from Claude Code's saved copy of ${copy.profile}. To take ${names.length === 1 ? "it" : "them"} out, ${busy ? "wait until that command has stopped, then " : ""}run ${copy.refresh.map((command) => `\`${command}\``).join(" and then ")}.`]
    : [];
}

// Reports only skills newly behind or newly enabled in a saved copy after apply(), so already-stale profiles are not
// repeated on unrelated switches.
export function newlyBehindSavedCopyEffects(before: readonly SavedCopy[], after: readonly SavedCopy[], known: string[]): string[] {
  const previous = new Map(before.map((copy) => [copy.profile, new Set(copy.behind.map((folder) => folder.toLowerCase()))]));
  return after.flatMap((copy) => {
    const seen = previous.get(copy.profile);
    const added = copy.behind.filter((folder) => !seen?.has(folder.toLowerCase()));
    return renewSavedCopyEffects(copy, savedCopySkillNames(copy, added, known));
  });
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
    const { skills, names } = pluginSkills(root, true);
    const generated = path.join(library, "generated", "marketplace", "plugins", slug);
    const current = pluginSkills(generated, false).skills;
    const behind = skills.filter((skill) => !holdsSkill(current, skill));
    // A profile that is gone has no plugin to install again.
    const commands = [`claude plugin uninstall ${id} --scope user --keep-data`, ...(fs.existsSync(generated) ? [`claude plugin install ${id} --scope user`] : [])];
    return [{
      profile: profiles.find((profile) => pluginSlug(profile.name) === slug)?.name ?? slug,
      skills, behind, refresh: behind.length ? commands : [],
      ...(Object.keys(names).length ? { names } : {}),
    }];
  });
}
