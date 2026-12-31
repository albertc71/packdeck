// Shared by the CLI and the desktop panel to tell when applied.effects already names a closed Antigravity, Codex or
// Claude Code plugins/cache folder in plain words, so the duplicate raw unreadable-path scan warning can be omitted
// from human-readable output while keeping unrelated warnings (such as closed skills subfolders inside plugin copies).
// The panel bundles this file, so it imports nothing.

export interface ClosedPluginWarningLike {
  code: string;
  path?: string;
  message: string;
}

export function closedPluginNoticeInEffects(place: string, effects: readonly string[]): boolean {
  return effects.some((line) =>
    ((line.startsWith(`Packdeck could not open ${place} (`) || line.startsWith(`Packdeck could not open ${place}, `))
      && (line.includes(", so it changed nothing there and left Antigravity's settings for unchecked profile plugins")
        || line.includes(", so it changed nothing there and could not check ")))
    || ((line.startsWith(`Packdeck could not list ${place} (`) || line.startsWith(`Packdeck could not list ${place}, `))
      && line.includes(", so it could not check all of "))
  );
}

export function closedPluginWarningCovered(
  warn: ClosedPluginWarningLike,
  effects: readonly string[],
  places?: readonly string[],
): boolean {
  if (warn.code !== "unreadable-path" || !warn.path) return false;
  if (!warn.message.startsWith(`${warn.path} could not be read (`) && !warn.message.startsWith(`${warn.path} could not be listed (`)) return false;
  return (places ?? [warn.path]).some((place) => closedPluginNoticeInEffects(place, effects));
}
