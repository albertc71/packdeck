import type { ExecutablePartPreview, PackChoice, ProfileImportPreview } from "./profile-sync.ts";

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

// How an import preview names a pack to pick, in the CLI and the desktop alike: a pack whose part for some of the
// choice's names cannot load here yet says why, so picking it is not taken for loading it now.
export function packChoiceOption(choice: PackChoice, packId: string): string {
  const waits = choice.waiting.find((item) => item.pack === packId);
  if (!waits) return packId;
  if (waits.until === "pack") return `${packId} (not on this computer)`;
  return `${packId} (${waits.names.join(", ")} ${waits.names.length > 1 ? "need" : "needs"} a yes here first)`;
}

// Whether an import preview leaves a profile's members as they are while a pack choice decides the order of its packs:
// the CLI and the desktop then say so beside Unchanged, so it is not read as nothing to decide, nor a pick as a change.
export function unchangedButPicked(preview: ProfileImportPreview, profile: ProfileImportPreview["profiles"][number]): boolean {
  return profile.action === "unchanged" && preview.packChoices.some((choice) => choice.profile === profile.name);
}
