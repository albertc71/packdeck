// What Restore left behind, summarized once per leftover folder or file while keeping every verbatim notice.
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

export type RestoreLeftoverObserved = "parts" | "manifest" | "files";

export interface RestoreLeftoverEntry {
  kind: RestoreLeftoverKind;
  folder: string;
  name?: string;
  reason?: string;
  // True when the leftover path is a single file (such as a quarantined command or subagent .md), not a folder.
  isFile?: boolean;
  // What Packdeck actually observed inside a copy, so the summary never asserts hooks or tool servers without evidence.
  observed?: RestoreLeftoverObserved;
}

export interface RestoreLeftoverFolder {
  folder: string;
  summary: string;
  // True only when Packdeck actually advises removing or deleting this item.
  removable: boolean;
  isFile?: boolean;
  // Common clean Claude Code cache folder holding this removable copy, with its literal relative path below it.
  parent?: string;
  relative?: string;
}

export interface RestoreLeftoverDetail {
  headline: string;
  folders: RestoreLeftoverFolder[];
  other: string[];
  details: string[];
  // True when headline names a failure rather than the auto-generated leftover count.
  customHeadline?: boolean;
}

const REMOVABLE_KINDS: ReadonlySet<RestoreLeftoverKind> = new Set(["claude-cache", "removable-copy"]);

function isSep(ch: string | undefined, sep: "/" | "\\"): boolean {
  return sep === "\\" ? ch === "\\" || ch === "/" : ch === "/";
}

// The list and summary show an item's name and path beside its reason, so the reason repeats neither.
export function briefly(reason: string, file: string | undefined, sep: "/" | "\\" = "/"): string {
  const said = reason.replace(/^(?:Cannot restore|Packdeck could not restore|Packdeck did not change|Packdeck left)\b[^,;]*?: /, "");
  if (file === undefined) return said;
  if (said === `${file} already exists`) return "something else is already there";
  // A path inside the file's folder names something else, so it stays whole.
  return said.replace(`: ${file}`, "").split(file).reduce((text, after) => text + (isSep(after[0], sep) ? file : "it") + after);
}

// Only strips native path separators so literal backslashes in POSIX folder names stay intact.
function trimTrailingSep(target: string, sep: "/" | "\\"): string {
  if (sep === "/") {
    if (target === "/") return target;
    return target.replace(/\/+$/, "");
  }
  if (target === "\\" || target === "/") return target;
  if (/^[A-Za-z]:[\\/]+$/.test(target)) return target.slice(0, 3);
  return target.replace(/[\\/]+$/, "");
}

function pathKey(target: string, sep: "/" | "\\"): string {
  const trimmed = trimTrailingSep(target, sep);
  return sep === "\\" ? trimmed.replace(/\\/g, "/") : trimmed;
}

function relativeInside(child: string, parent: string, sep: "/" | "\\"): string | null {
  const childTrim = trimTrailingSep(child, sep);
  const parentTrim = trimTrailingSep(parent, sep);
  if (sep === "/") {
    if (parentTrim === "/") return childTrim.startsWith("/") && childTrim.length > 1 ? childTrim.slice(1) : null;
    return childTrim.startsWith(`${parentTrim}/`) && childTrim.length > parentTrim.length + 1
      ? childTrim.slice(parentTrim.length + 1)
      : null;
  }
  const childKey = childTrim.replace(/\\/g, "/");
  const parentKey = parentTrim.replace(/\\/g, "/");
  if (childKey.length <= parentKey.length) return null;
  if (parentKey === "/" || /^[A-Za-z]:\/$/.test(parentKey)) {
    return childKey.startsWith(parentKey) ? childTrim.slice(parentTrim.length) : null;
  }
  return childKey.startsWith(`${parentKey}/`) ? childTrim.slice(parentTrim.length + 1) : null;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function joinWords(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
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

export function restoreLeftoverHeadline(folders: readonly RestoreLeftoverFolder[], otherCount: number): string {
  const folderCount = folders.filter((item) => !item.isFile).length;
  const fileCount = folders.filter((item) => item.isFile).length;
  const parts: string[] = [];
  if (folderCount > 0) parts.push(plural(folderCount, "leftover folder"));
  if (fileCount > 0) parts.push(plural(fileCount, "leftover file"));
  if (otherCount > 0) parts.push(plural(otherCount, folderCount + fileCount > 0 ? "other notice" : "notice"));
  return parts.length > 0 ? `Restored settings, with ${joinWords(parts)}.` : "Restored settings, with leftovers.";
}

export function appendRestoreOther(detail: RestoreLeftoverDetail, extra: readonly string[]): RestoreLeftoverDetail {
  const added = uniqueStrings(extra).filter((line) => !detail.details.includes(line));
  if (added.length === 0) return detail;
  const other = uniqueStrings([...detail.other, ...added]);
  const details = uniqueStrings([...detail.details, ...added]);
  const headline = detail.customHeadline ? detail.headline : restoreLeftoverHeadline(detail.folders, other.length);
  return { ...detail, headline, other, details };
}

function blockedSummary(
  entries: RestoreLeftoverEntry[],
  target: string,
  kind: "blocked-skill" | "waiting-skill" | "blocked-entity",
  sep: "/" | "\\",
): string {
  const names = uniqueStrings(entries.map((entry) => entry.name).filter((name): name is string => Boolean(name)));
  const reasons = uniqueStrings(entries.map((entry) => (entry.reason ? briefly(entry.reason, target, sep).trim() : "")).filter(Boolean));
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

function observedPhrase(observed: ReadonlySet<RestoreLeftoverObserved>): "parts" | "manifest" | "files" | "none" {
  if (observed.has("parts")) return "parts";
  if (observed.has("manifest")) return "manifest";
  if (observed.has("files")) return "files";
  return "none";
}

export function summarizeRestoreLeftovers(input: {
  entries: readonly RestoreLeftoverEntry[];
  other?: readonly string[];
  details: readonly string[];
  baseHeadline?: string;
  auditFailed?: boolean;
  sep?: "/" | "\\";
}): RestoreLeftoverDetail {
  const sep: "/" | "\\" = input.sep ?? "/";
  const auditFailed = input.auditFailed === true;
  type Group = { key: string; folder: string; isFile: boolean; entries: RestoreLeftoverEntry[] };
  const groups = new Map<string, Group>();
  for (const entry of input.entries) {
    const folder = trimTrailingSep(entry.folder, sep);
    const key = pathKey(folder, sep);
    const existing = groups.get(key);
    if (existing) {
      existing.entries.push(entry);
      if (!entry.isFile) existing.isFile = false;
    } else {
      groups.set(key, { key, folder, isFile: entry.isFile === true, entries: [entry] });
    }
  }

  const all = [...groups.values()];
  const hasNonRemovable = (group: Group) => group.entries.some((entry) => !REMOVABLE_KINDS.has(entry.kind));
  const hasNonRemovableAtOrInside = (group: Group) =>
    auditFailed || all.some((other) => (other.key === group.key || (!group.isFile && relativeInside(other.folder, group.folder, sep) !== null)) && hasNonRemovable(other));

  // A clean Claude Code cache folder never drops its distinct child copy folders: when child copies exist, each child
  // is named once under that common cache parent instead of hiding distinct profile copies behind the parent path.
  const cleanClaudeParents = all
    .filter((group) => !group.isFile && group.entries.some((entry) => entry.kind === "claude-cache") && !hasNonRemovableAtOrInside(group))
    .sort((a, b) => b.folder.length - a.folder.length);
  const parentOfChild = new Map<string, { parent: string; relative: string }>();
  const cleanParentsWithChildren = new Set<string>();
  for (const group of all) {
    for (const parent of cleanClaudeParents) {
      if (parent.key === group.key) continue;
      const rel = relativeInside(group.folder, parent.folder, sep);
      if (rel !== null) {
        parentOfChild.set(group.key, { parent: parent.folder, relative: rel });
        cleanParentsWithChildren.add(parent.key);
        break;
      }
    }
  }

  const folders: RestoreLeftoverFolder[] = [];
  for (const group of all) {
    const kinds = new Set(group.entries.map((entry) => entry.kind));
    // When a clean claude-cache folder only carried the cache notice and all its leftover child copies are named
    // individually under it, omit the duplicate parent row so the folder count matches the distinct copies left behind.
    if (cleanParentsWithChildren.has(group.key) && kinds.size === 1 && kinds.has("claude-cache")) continue;

    const unsafe = hasNonRemovableAtOrInside(group);
    const removable = !unsafe && (kinds.has("claude-cache") || kinds.has("removable-copy"));
    const observed = observedPhrase(new Set(group.entries.map((entry) => entry.observed).filter((item): item is RestoreLeftoverObserved => item !== undefined)));
    const cacheParent = removable ? parentOfChild.get(group.key) : undefined;

    let summary: string;
    if (removable) {
      if (kinds.has("claude-cache")) {
        summary = observed === "parts"
          ? "Claude Code kept Packdeck's old plugin copies here, still holding hooks or tool servers without a current yes; you can delete this folder."
          : observed === "manifest"
            ? "Claude Code kept Packdeck's old plugin copies here with an unexpected plugin manifest; you can delete this folder."
            : observed === "files"
              ? "Claude Code kept Packdeck's old plugin copies here with unapproved plugin files; you can delete this folder."
              : "Claude Code kept Packdeck's old plugin copies here; you can delete this folder.";
      } else if (cacheParent) {
        summary = observed === "parts"
          ? "Claude Code kept this old plugin copy, still holding hooks or tool servers without a current yes; you can remove this folder or delete the cache folder."
          : observed === "manifest"
            ? "Claude Code kept this old plugin copy with an unexpected plugin manifest; you can remove this folder or delete the cache folder."
            : observed === "files"
              ? "Claude Code kept this old plugin copy with unapproved plugin files; you can remove this folder or delete the cache folder."
              : "Claude Code kept this old plugin copy; you can remove this folder or delete the cache folder.";
      } else {
        summary = observed === "parts"
          ? "Still holds hooks or tool servers without a current yes; remove this folder to take them out."
          : observed === "manifest"
            ? "Plugin manifest does not match what Packdeck writes; remove this folder to take it out."
            : observed === "files"
              ? "Still holds unapproved plugin files; remove this folder to take them out."
              : "Old plugin copy left behind; remove this folder to take it out.";
      }
    } else {
      const parts: string[] = [];
      if (kinds.has("blocked-skill")) {
        parts.push(blockedSummary(group.entries.filter((entry) => entry.kind === "blocked-skill"), group.folder, "blocked-skill", sep));
      }
      if (kinds.has("waiting-skill")) {
        parts.push(blockedSummary(group.entries.filter((entry) => entry.kind === "waiting-skill"), group.folder, "waiting-skill", sep));
      }
      if (kinds.has("blocked-entity")) {
        parts.push(blockedSummary(group.entries.filter((entry) => entry.kind === "blocked-entity"), group.folder, "blocked-entity", sep));
      }
      // Unfinished takes precedence: a folder Restore stopped rewriting must never be described as left as it was.
      if (kinds.has("unfinished")) {
        parts.push("Packdeck did not finish rewriting or checking this folder; parts of it may have been changed and it may still hold hooks or tool servers.");
      } else if (kinds.has("unverified")) {
        parts.push("Packdeck could not check or verify this folder and left it as it is; it may still hold hooks or tool servers.");
      } else if (kinds.has("kept")) {
        parts.push("Packdeck kept this folder as it is without checking it; it may still hold hooks or tool servers.");
      } else {
        if (kinds.has("antigravity-copy")) {
          parts.push(
            observed === "parts"
              ? "Antigravity's copy was left as it is and still holds hooks or tool servers."
              : observed === "manifest"
                ? "Antigravity's copy was left as it is with an unexpected plugin manifest."
                : observed === "files"
                  ? "Antigravity's copy was left as it is and still holds unapproved plugin files."
                  : "Antigravity's copy was left as it is.",
          );
        }
        if (kinds.has("grok-plugin")) {
          parts.push("Grok Build plugin folder was left as it is.");
        }
      }
      if (parts.length === 0) {
        summary = kinds.has("claude-cache")
          ? (auditFailed
            ? "Claude Code kept old plugin copies here, and Packdeck could not check them; review the full details below."
            : "Claude Code kept old plugin copies here, and some could not be checked; review the full details below.")
          : (auditFailed
            ? "Packdeck could not check the agents' copies; review the full details below."
            : "Part of this folder could not be checked; review the full details below.");
      } else {
        summary = parts.join(" ");
      }
    }

    folders.push({
      folder: group.folder,
      summary,
      removable,
      ...(group.isFile ? { isFile: true } : {}),
      ...(cacheParent ? { parent: cacheParent.parent, relative: cacheParent.relative } : {}),
    });
  }

  const other = uniqueStrings(input.other ?? []);
  const details = uniqueStrings(input.details);
  const customHeadline = input.baseHeadline !== undefined;
  const headline = customHeadline ? input.baseHeadline! : restoreLeftoverHeadline(folders, other.length);
  return { headline, folders, other, details, ...(customHeadline ? { customHeadline: true } : {}) };
}

export function isRestoreLeftoverDetail(value: unknown): value is RestoreLeftoverDetail {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.headline === "string"
    && (candidate.customHeadline === undefined || typeof candidate.customHeadline === "boolean")
    && Array.isArray(candidate.folders)
    && candidate.folders.every((item) => {
      if (!item || typeof item !== "object") return false;
      const row = item as Record<string, unknown>;
      return typeof row.folder === "string"
        && typeof row.summary === "string"
        && typeof row.removable === "boolean"
        && (row.isFile === undefined || typeof row.isFile === "boolean")
        && (row.parent === undefined || typeof row.parent === "string")
        && (row.relative === undefined || typeof row.relative === "string");
    })
    && Array.isArray(candidate.other)
    && candidate.other.every((item) => typeof item === "string")
    && Array.isArray(candidate.details)
    && candidate.details.every((item) => typeof item === "string");
}
