// What Restore left behind, summarized once per folder while keeping every verbatim notice.
// The desktop window reads this too, so it imports nothing from Node.

export type RestoreLeftoverKind =
  | "blocked-skill"
  | "waiting-skill"
  | "blocked-entity"
  | "claude-cache"
  | "removable-copy"
  | "antigravity-copy"
  | "grok-plugin"
  | "unverified"
  | "unfinished"
  | "kept";

export interface RestoreLeftoverEntry {
  kind: RestoreLeftoverKind;
  folder: string;
  name?: string;
  reason?: string;
}

export interface RestoreLeftoverFolder {
  folder: string;
  summary: string;
  // True only when Packdeck actually advises removing or deleting this folder.
  removable: boolean;
}

export interface RestoreLeftoverDetail {
  headline: string;
  folders: RestoreLeftoverFolder[];
  other: string[];
  details: string[];
}

const REMOVABLE_KINDS: ReadonlySet<RestoreLeftoverKind> = new Set(["claude-cache", "removable-copy"]);

function trimTrailingSep(folder: string): string {
  if (folder === "/" || folder === "\\") return folder;
  if (/^[A-Za-z]:[\\/]+$/.test(folder)) return folder.slice(0, 3);
  return folder.replace(/[\\/]+$/, "");
}

function normalizeKey(folder: string): string {
  const trimmed = trimTrailingSep(folder);
  return trimmed.replace(/\\/g, "/");
}

function isStrictChild(childKey: string, parentKey: string): boolean {
  if (childKey.length <= parentKey.length) return false;
  if (parentKey === "/" || /^[A-Za-z]:\/$/.test(parentKey)) return childKey.startsWith(parentKey);
  return childKey.startsWith(`${parentKey}/`);
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function briefReason(reason: string | undefined, folder: string): string {
  if (!reason) return "";
  const said = reason.replace(/^(?:Cannot restore|Packdeck could not restore|Packdeck did not change|Packdeck left)\b[^,;]*?: /, "").trim();
  if (!said) return "";
  if (said === `${folder} already exists`) return "something else is already there";
  const sep = folder.includes("\\") ? "\\" : "/";
  return said.replace(`: ${folder}`, "").split(folder).reduce((text, after) => text + (after.startsWith(sep) ? folder : "it") + after);
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function blockedSummary(entries: RestoreLeftoverEntry[], folder: string, kind: "blocked-skill" | "waiting-skill" | "blocked-entity"): string {
  const names = uniqueStrings(entries.map((entry) => entry.name).filter((name): name is string => Boolean(name)));
  const reasons = uniqueStrings(entries.map((entry) => briefReason(entry.reason, folder)).filter(Boolean));
  const rawSubject = kind === "blocked-entity"
    ? (names.length ? names.join(", ") : "A quarantined item")
    : names.length === 1
      ? `Skill ${names[0]}`
      : names.length > 1
        ? `Skills ${names.join(", ")}`
        : "A quarantined skill";
  const subject = rawSubject ? rawSubject[0].toUpperCase() + rawSubject.slice(1) : "A quarantined item";
  const detail = reasons.length > 0 ? ` (${reasons.join("; ")})` : kind === "waiting-skill" ? " (its folder could not be opened)" : "";
  return `${subject} stayed switched off${detail}.`;
}

export function summarizeRestoreLeftovers(input: {
  entries: readonly RestoreLeftoverEntry[];
  other?: readonly string[];
  details: readonly string[];
  baseHeadline?: string;
}): RestoreLeftoverDetail {
  type Group = { key: string; folder: string; entries: RestoreLeftoverEntry[] };
  const groups = new Map<string, Group>();
  for (const entry of input.entries) {
    const folder = trimTrailingSep(entry.folder);
    const key = normalizeKey(folder);
    const existing = groups.get(key);
    if (existing) existing.entries.push(entry);
    else groups.set(key, { key, folder, entries: [entry] });
  }

  const all = [...groups.values()];
  const hasNonRemovable = (group: Group) => group.entries.some((entry) => !REMOVABLE_KINDS.has(entry.kind));
  const hasNonRemovableAtOrInside = (key: string) =>
    all.some((group) => (group.key === key || isStrictChild(group.key, key)) && hasNonRemovable(group));

  // Only a Claude Code cache folder with no non-removable item at or inside it absorbs plain removable child copies.
  const cleanClaudeParents = new Set(
    all
      .filter((group) => group.entries.some((entry) => entry.kind === "claude-cache") && !hasNonRemovableAtOrInside(group.key))
      .map((group) => group.key),
  );
  const foldedIntoParent = new Set<string>();
  const parentHoldsParts = new Set<string>();
  for (const group of all) {
    const parent = [...cleanClaudeParents].find((parentKey) => isStrictChild(group.key, parentKey));
    if (parent !== undefined) {
      foldedIntoParent.add(group.key);
      if (group.entries.some((entry) => entry.kind === "removable-copy")) parentHoldsParts.add(parent);
    }
  }

  const folders: RestoreLeftoverFolder[] = [];
  for (const group of all) {
    if (foldedIntoParent.has(group.key)) continue;
    const kinds = new Set(group.entries.map((entry) => entry.kind));
    const unsafe = hasNonRemovableAtOrInside(group.key);
    const removable = !unsafe && (kinds.has("claude-cache") || kinds.has("removable-copy"));

    let summary: string;
    if (removable) {
      if (kinds.has("claude-cache")) {
        const holdsParts = kinds.has("removable-copy") || parentHoldsParts.has(group.key);
        summary = holdsParts
          ? "Claude Code kept Packdeck's old plugin copies here, still holding hooks or tool servers without a current yes; you can delete this folder."
          : "Claude Code kept Packdeck's old plugin copies here; you can delete this folder.";
      } else {
        summary = "Still holds hooks or tool servers without a current yes; remove this folder to take them out.";
      }
    } else {
      const parts: string[] = [];
      if (kinds.has("blocked-skill")) {
        parts.push(blockedSummary(group.entries.filter((entry) => entry.kind === "blocked-skill"), group.folder, "blocked-skill"));
      }
      if (kinds.has("waiting-skill")) {
        parts.push(blockedSummary(group.entries.filter((entry) => entry.kind === "waiting-skill"), group.folder, "waiting-skill"));
      }
      if (kinds.has("blocked-entity")) {
        parts.push(blockedSummary(group.entries.filter((entry) => entry.kind === "blocked-entity"), group.folder, "blocked-entity"));
      }
      if (kinds.has("unfinished")) {
        parts.push("Packdeck did not finish rewriting or checking this folder; it may still hold hooks or tool servers.");
      }
      if (kinds.has("unverified")) {
        parts.push("Packdeck could not check or verify this folder and left it as it is; it may still hold hooks or tool servers.");
      }
      if (kinds.has("kept")) {
        parts.push("Packdeck kept this folder as it is without checking it; it may still hold hooks or tool servers.");
      }
      if (kinds.has("antigravity-copy")) {
        parts.push("Antigravity's copy was left as it is and may still hold hooks or tool servers.");
      }
      if (kinds.has("grok-plugin")) {
        parts.push("Grok Build plugin folder was left as it is.");
      }
      // A cache or copy folder that became non-removable only because of an unverified/non-removable descendant.
      if (parts.length === 0) {
        summary = kinds.has("claude-cache")
          ? "Claude Code kept old plugin copies here, and some could not be checked; review the full details below."
          : "Left as it is because part of this folder could not be checked; it may still hold hooks or tool servers.";
      } else {
        summary = parts.join(" ");
      }
    }
    folders.push({ folder: group.folder, summary, removable });
  }

  const other = uniqueStrings(input.other ?? []);
  const details = uniqueStrings(input.details);
  const headline = input.baseHeadline !== undefined
    ? input.baseHeadline
    : folders.length > 0 && other.length > 0
      ? `Restored settings, with ${plural(folders.length, "leftover folder")} and ${plural(other.length, "other notice")}.`
      : folders.length > 0
        ? `Restored settings, with ${plural(folders.length, "leftover folder")}.`
        : other.length > 0
          ? `Restored settings, with ${plural(other.length, "notice")}.`
          : "Restored settings, with leftovers.";

  return { headline, folders, other, details };
}

export function isRestoreLeftoverDetail(value: unknown): value is RestoreLeftoverDetail {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.headline === "string"
    && Array.isArray(candidate.folders)
    && candidate.folders.every((item) => item && typeof item === "object"
      && typeof (item as Record<string, unknown>).folder === "string"
      && typeof (item as Record<string, unknown>).summary === "string"
      && typeof (item as Record<string, unknown>).removable === "boolean")
    && Array.isArray(candidate.other)
    && candidate.other.every((item) => typeof item === "string")
    && Array.isArray(candidate.details)
    && candidate.details.every((item) => typeof item === "string");
}
