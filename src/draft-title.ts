// Short, human-readable display names and summaries for Create, Add pack, and Drafts rows.

function lastSegment(value?: string | null): string {
  const parts = (value ?? "").trim().replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? "";
}

// Short name for a checked pack: the last segment of its packId, falling back to the final path or URL segment
// (or marketplace entry name in parentheses) while staging or for threads recorded before this helper existed.
export function packShortName(packId?: string | null, fallback?: string | null): string {
  const fromPack = lastSegment(packId);
  if (fromPack) return fromPack;
  const raw = (fallback ?? "").trim();
  if (!raw) return "";
  const entry = /\(([^()]+)\)\s*$/.exec(raw);
  if (entry?.[1]?.trim()) return entry[1].trim();
  const cleaned = raw.replace(/[?#].*$/, "").replace(/\.git$/i, "");
  return lastSegment(cleaned) || raw;
}

function joinList(items: readonly string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function plural(n: number, one: string): string {
  return `${n} ${n === 1 ? one : `${one}s`}`;
}

// Summary line under a Mix reply: counts whole packs as packs and single items as skills, and names the chosen
// source profiles (falling back to "your profiles" only for legacy drafts recorded without profile names).
export function formatMixSentence(
  choices: ReadonlyArray<{ member?: { skillName?: string; kind?: string; memberId?: string } }>,
  profiles?: readonly string[] | null,
): string {
  let packs = 0;
  let skills = 0;
  for (const choice of choices) {
    const member = choice.member;
    const wholePack = Boolean(member && !member.skillName && (!member.kind || member.kind === "skill") && !member.memberId);
    if (wholePack) packs += 1;
    else skills += 1;
  }
  const subject = packs > 0 && skills > 0
    ? `${plural(packs, "pack")} and ${plural(skills, "skill")}`
    : packs > 0
      ? plural(packs, "pack")
      : plural(skills, "skill");
  const named = Array.isArray(profiles) ? profiles.map((p) => p.trim()).filter(Boolean) : [];
  const origin = named.length > 0 ? joinList(named) : "your profiles";
  return `${subject} from ${origin}.`;
}
