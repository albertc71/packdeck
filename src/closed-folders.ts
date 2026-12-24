// Agents' own folders, such as ~/.claude, that Packdeck cannot look inside.
import fs from "node:fs";
import path from "node:path";
import { insideSource, resolveHarnessHomes } from "./paths.ts";
import { isGone } from "./skills.ts";
import type { Homes } from "./types.ts";

export interface ClosedFolder {
  path: string;
  error: NodeJS.ErrnoException;
}

let showing = false;

// For work that only shows what is on this computer: an agent's own folder, or a folder inside its agents folder, that
// Packdeck cannot look inside then reads as empty and everything else still shows. So whoever lists things in this also
// names closedAgentFolders and each folder scanAgents reports through unopened. Every write runs outside it and stops at
// such a folder, because taking it for empty could drop Packdeck's record of what it wrote there. work is synchronous,
// so no write in this process runs meanwhile.
export function whileShowing<T>(work: () => T): T {
  const outer = showing;
  showing = true;
  try {
    return work();
  } finally {
    showing = outer;
  }
}

export const isShowing = (): boolean => showing;

export const closedWhileShowing = (folder: string): boolean => showing && closedBy(folder) !== undefined;

// The error that keeps Packdeck from looking inside folder, if one does. Asking about a name inside is what tells: a
// folder without search permission can still be found, and even listed. A folder that is not there is not closed.
export function closedBy(folder: string): NodeJS.ErrnoException | undefined {
  try {
    fs.lstatSync(path.join(folder, "skills"), { throwIfNoEntry: false });
    return undefined;
  } catch (error) {
    return isGone(error) ? undefined : (error as NodeJS.ErrnoException);
  }
}

// Each folder is named once, by the outermost closed one: with ~/.config closed, nothing can say whether
// ~/.config/opencode is there. A person's custom folders are not agents' own, and the skill scan names those itself.
export function closedAgentFolders(homes: Homes): ClosedFolder[] {
  const { userHome: _user, grokSystem: _system, ...agentHomes } = resolveHarnessHomes(homes);
  const closed = new Map<string, NodeJS.ErrnoException>();
  for (const folder of [...Object.values(agentHomes), ...homes.skillRoots.filter((root) => !root.custom).map((root) => path.dirname(root.path)), ...(homes.unresolvedParents ?? [])]) {
    const error = closedBy(folder);
    if (!error) continue;
    let outermost = folder;
    for (let above = path.dirname(folder); above !== outermost && closedBy(above); above = path.dirname(above)) outermost = above;
    if (!closed.has(outermost)) closed.set(outermost, error);
  }
  return [...closed].map(([at, error]) => ({ path: at, error }));
}

// The skill scan also meets the folders inside a closed one, which its name covers.
export const insideClosed = (closed: ClosedFolder[], target: string): boolean => closed.some((folder) => insideSource(target, folder.path));
