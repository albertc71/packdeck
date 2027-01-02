// The folder name a skill gets in an agent's folder and in a profile's plugin, shared with the desktop panel.
export function skillLinkName(name: string): string {
  // Windows rejects a colon in a folder name, and some installed skills use one.
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/[. ]+$/g, "");
  return safe || "skill";
}

// Two skills with one key would take one folder where letter case is ignored.
export function skillNameKey(name: string): string {
  return skillLinkName(name).toLowerCase();
}

// Whether folders of a saved copy hold a skill, whatever case its name is written in.
export function holdsSkill(folders: string[], name: string): boolean {
  const key = skillNameKey(name);
  return folders.some((folder) => folder.toLowerCase() === key);
}

// Whether folders of a saved copy hold a skill, by folder name or SKILL.md name, whatever case is used.
export function copyHoldsFolders(folders: string[], names: Record<string, string> | undefined, skill: string): boolean {
  if (holdsSkill(folders, skill)) return true;
  if (!names) return false;
  const lower = skill.toLowerCase();
  return folders.some((folder) => names[folder]?.toLowerCase() === lower);
}

// A saved copy knows its skills by folder, and the rest of Packdeck by name, since a folder cannot hold every character
// a name can. A folder no known name gives stands for itself.
export function skillNamesIn(folders: string[], names: string[]): string[] {
  return folders.flatMap((folder) => {
    const known = names.filter((name) => holdsSkill([folder], name));
    return known.length ? [...new Set(known)] : [folder];
  });
}
