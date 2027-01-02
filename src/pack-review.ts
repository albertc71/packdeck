// One pack's full list of hooks and tool servers waiting for a yes, and the rule for one decision over it.
import type { ReachCard } from "./checks.ts";
import { PackdeckError } from "./store.ts";

export interface ReviewPart {
  id: string;
  kind: "hook" | "server";
  hash: string;
  // Why Packdeck will never switch it on, or null.
  refused: string | null;
  // It had a yes for other bytes.
  changed: boolean;
  // A server's name, or a hook's event.
  name: string;
  matcher?: string;
  // The whole command as the pack gives it. A server's secret values are hidden, as everywhere it is shown.
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  headerKeys?: string[];
  // The pack's files the yes covers; for a refused part, those it names.
  files: string[];
  reach: ReachCard;
}

export interface PackReview {
  packId: string;
  parts: ReviewPart[];
  // Files of the pack that may declare hooks or tool servers and could not be read, so the list cannot hold them.
  unread: { file: string; reason: string }[];
  // Agents that load this pack as its own plugin, which runs without any yes given here.
  ownPlugins: { agent: string; pluginId: string }[];
}

export type ShownPart = Pick<ReviewPart, "id" | "hash" | "refused">;

export const LIST_CHANGED = "The list changed since it was shown, so nothing was saved. Read it again.";

const line = (part: ShownPart) => JSON.stringify([part.id, part.hash, part.refused !== null]);

// The parts a decision covers. It is refused as a whole unless the list the person was shown is the current one, so a
// yes never reaches bytes they did not see, and unless every picked id is a part of it that Packdeck would switch on.
export function pickShown<T extends Pick<ReviewPart, "id" | "hash" | "refused">>(current: T[], shown: ShownPart[], picked: string[]): T[] {
  const now = current.map(line).sort();
  const seen = shown.map(line).sort();
  if (now.length !== seen.length || now.some((item, index) => item !== seen[index])) throw new PackdeckError(LIST_CHANGED);
  if (picked.length === 0) throw new PackdeckError("nothing is picked");
  return [...new Set(picked)].map((id) => {
    const part = current.find((item) => item.id === id);
    if (!part) throw new PackdeckError(`${id} is not on this pack's list`);
    if (part.refused !== null) throw new PackdeckError(`${id} cannot be switched on: ${part.refused}`);
    return part;
  });
}
