// Short, human-readable display name for checked packs in Create, Add pack, and Drafts rows.

function lastSegment(value?: string | null): string {
  const parts = (value ?? "").trim().replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? "";
}

// Short name for a checked pack: the last segment of its packId, or the short name extracted from a full source
// (an http/https link or a path). An already short name is returned unchanged so folders like "review-kit (1)"
// or "c#-tools" are never altered when read back from a saved thread title.
export function packShortName(packId?: string | null, fallback?: string | null): string {
  const fromPack = lastSegment(packId);
  if (fromPack) return fromPack;
  const raw = (fallback ?? "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) {
    const entry = /\s+\(([^()]+)\)\s*$/.exec(raw);
    if (entry?.[1]?.trim()) return entry[1].trim();
    const cleaned = raw.replace(/[?#].*$/, "").replace(/[\\/]+$/, "").replace(/\.git$/i, "");
    return lastSegment(cleaned) || raw;
  }
  if (/[\\/]/.test(raw)) return lastSegment(raw) || raw;
  return raw;
}
