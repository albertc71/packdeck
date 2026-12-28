// The folder name a skill gets in an agent's folder and in a profile's plugin, shared with the desktop panel.
export function skillLinkName(name: string): string {
  // Windows rejects a colon in a folder name, and some installed skills use one.
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/[. ]+$/g, "");
  return safe || "skill";
}

// A saved copy knows its skills by folder, and the rest of Packdeck by name, since a folder cannot hold every character
// a name can. A folder no known name gives stands for itself.
export function skillNamesIn(folders: string[], names: string[]): string[] {
  return folders.flatMap((folder) => {
    const known = names.filter((name) => skillLinkName(name) === folder);
    return known.length ? [...new Set(known)] : [folder];
  });
}
