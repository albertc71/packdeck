import type { GitRefKind } from "./types.ts";

// The desktop panel draws these words too, so this file imports nothing that runs only in Node.
export function ignoredLinkPartNotice(part: string, copy: { branch?: string | null; refKind?: GitRefKind; commit?: string | null }): string {
  const used = copy.refKind === "commit" && copy.commit ? `commit ${copy.commit.slice(0, 12)}`
    : copy.branch ? (copy.refKind === "tag" ? `tag ${copy.branch}` : copy.refKind === "branch" ? `the ${copy.branch} branch` : copy.branch)
    : null;
  return `Packdeck ignored #${part} at the end of the link.${used ? ` This copy is from ${used}.` : ""}`;
}
