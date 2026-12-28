// The words the packdeck command and the app both use for what an update would change. Browser-safe.
import type { ReviewAccess, ReviewPart, ReviewWarning, UpdateReview } from "./update-review.ts";

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function versionLine(review: UpdateReview): string | null {
  if (review.version) return `Version ${review.version.from} to ${review.version.to}`;
  return review.commit ? `Commit ${review.commit.from} to ${review.commit.to}` : null;
}

const PART_NOUN = { hook: "hook", server: "tool server" } as const;

// One line for each kind of part and change, such as "1 hook changed".
export function partGroups(parts: ReviewPart[]): Array<{ kind: ReviewPart["kind"]; change: ReviewPart["change"]; title: string; note: string; parts: ReviewPart[] }> {
  return (["hook", "server"] as const).flatMap((kind) => (["changed", "added", "removed"] as const).flatMap((change) => {
    const group = parts.filter((part) => part.kind === kind && part.change === change);
    if (group.length === 0) return [];
    const refused = group.filter((part) => part.refused).length;
    const off = change === "removed" ? "Gone once you update."
      : refused === group.length ? "Packdeck will not switch it on."
      : `Off until you say yes${change === "changed" ? " again" : ""}.${refused > 0 ? ` Packdeck will not switch on ${refused} of them.` : ""}`;
    return [{ kind, change, title: `${count(group.length, PART_NOUN[kind])} ${change === "added" ? "added" : change}`, note: off, parts: group }];
  }));
}

const ACCESS: Record<ReviewAccess["kind"], { first: string; before: string; more: string }> = {
  network: { first: "It can now use the network", before: "It could not before.", more: "New network use" },
  shell: { first: "It can now run commands", before: "It could not before.", more: "New commands" },
  files: { first: "It can now read or write files", before: "It could not before.", more: "New file access" },
  privateData: { first: "It can now reach private data", before: "It could not before.", more: "New private data within reach" },
  untrustedContent: { first: "It now reads what other people write", before: "It did not before.", more: "New outside content" },
  unpinned: { first: "It now relies on downloads that can change", before: "It did not before.", more: "New downloads that can change" },
};

// What the checks read in the files' words, not what a run was seen to do.
export function accessLine(access: ReviewAccess): { title: string; note: string } {
  const named = !access.first || access.kind === "privateData" || access.kind === "untrustedContent" || access.kind === "unpinned";
  const whats = named ? `${access.whats.join("; ")}.` : "";
  const note = [access.first ? ACCESS[access.kind].before : "", whats && `${whats[0].toUpperCase()}${whats.slice(1)}`].filter(Boolean).join(" ");
  return { title: ACCESS[access.kind][access.first ? "first" : "more"], note };
}

export function filesLine(review: UpdateReview): string {
  const of = (change: string) => review.files.filter((file) => file.change === change).length;
  const parts = [[of("changed"), "changed"], [of("added"), "added"], [of("removed"), "removed"]].filter(([n]) => n) as Array<[number, string]>;
  return parts.map(([n, word], index) => (index === 0 ? `${count(n, "file")} ${word}` : `${n} ${word}`)).join(", ");
}

export function warningsLine(warnings: ReviewWarning[]): string {
  return count(warnings.length, "new warning");
}

export function warningPlace(warning: ReviewWarning): string {
  // Line rules name the line in the message itself.
  const line = warning.line && !warning.message.startsWith(`Line ${warning.line} `) ? `:${warning.line}` : "";
  return [warning.skill, warning.file && `${warning.file}${line}`].filter(Boolean).join(", ");
}

export const CUT_WARNINGS = "The checks stopped at their limit, so there may be new warnings not listed here.";
