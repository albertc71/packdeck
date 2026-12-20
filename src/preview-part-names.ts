import type { ExecutablePartPreview } from "./profile-sync.ts";

// How an import preview names a part, in the CLI and the desktop alike. A part id means nothing to a person, so a part
// goes by the label Parts shows. Two parts of one pack can share a label (editing only a hook's command keeps its event
// and matcher and gives it a new id), so a shared label keeps the part's id beside it. Every part a preview names is
// among its executable parts.
export function previewPartNames(parts: readonly ExecutablePartPreview[]): (packId: string, id: string) => string {
  const labels = new Map<string, string>();
  const holders = new Map<string, Set<string>>();
  for (const part of parts) {
    labels.set(`${part.packId}\0${part.id}`, part.label);
    const label = `${part.packId}\0${part.label}`;
    holders.set(label, (holders.get(label) ?? new Set<string>()).add(part.id));
  }
  return (packId, id) => {
    const label = labels.get(`${packId}\0${id}`);
    if (label === undefined) return id;
    return holders.get(`${packId}\0${label}`)!.size > 1 ? `${label} (${id})` : label;
  };
}
