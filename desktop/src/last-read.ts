import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { claudeServersDigest, type RebuildReads } from "../../src/rebuild-reads.ts";
import { resolveLinks } from "../../src/resolve-links.ts";

// A file larger than this is never held, so a change to it always refreshes.
const LARGEST_FILE = 8 * 1024 * 1024;
// Two writes this close together can carry the same times, so times alone do not show the second one.
const SAME_TIMES_MS = 100;

// The times and identity of a plain file, which move with every write; null for a link, a folder or nothing.
function timesOf(file: string): { times: string; mode: bigint; size: bigint; changedAt: number } | null {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  return { times: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`, mode: stat.mode, size: stat.size, changedAt: Number(stat.ctimeNs / 1_000_000n) };
}

// held is what a rebuild can tell apart: the content, the mode, and where links on the way to the file lead.
function printOf(file: string, claudeJson: string): { held: string; times: string; changedAt: number } | null {
  try {
    const before = timesOf(file);
    if (!before || before.size > LARGEST_FILE && file !== claudeJson) return null;
    const content = file === claudeJson ? claudeServersDigest(file) : createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const real = resolveLinks(file);
    if (content === null || timesOf(file)?.times !== before.times) return null;
    return { held: `${before.mode}:${real}:${content}`, times: before.times, changedAt: before.changedAt };
  } catch {
    return null;
  }
}

function sameTimes(file: string, times: string): boolean {
  try { return timesOf(file)?.times === times; } catch { return false; }
}

// What the last rebuild read, so a change that left the same thing behind, as Packdeck's own write does once the panel
// has read it, needs no second rebuild.
export function createLastRead(reads: () => RebuildReads) {
  let read = new Map<string, string>();
  let claudeJson = "";
  return {
    forget(): void { read.clear(); },
    // Runs a rebuild, and holds each listed file that stayed as it was from before the rebuild until after it. Any
    // other may have been read halfway, so a change to it still refreshes.
    during<T>(rebuild: () => T): T {
      read = new Map();
      const list = reads();
      claudeJson = list.claudeJson;
      const startedAt = Date.now();
      const before = [...list.files, ...list.scripts, claudeJson].map((file) => ({ file, print: printOf(file, claudeJson) }));
      const value = rebuild();
      for (const { file, print } of before) {
        if (!print || !sameTimes(file, print.times)) continue;
        if (print.changedAt < startedAt - SAME_TIMES_MS || printOf(file, claudeJson)?.held === print.held) read.set(path.resolve(file), print.held);
      }
      return value;
    },
    // Whether every changed path is a listed plain file that still holds what the last rebuild read. When one does not,
    // all are forgotten: whoever hears of them may show something newer than that rebuild did, such as the tray menu.
    stillHolds(changed: string[]): boolean {
      const same = changed.length > 0 && changed.every((file) => {
        const held = read.get(path.resolve(file));
        return held !== undefined && printOf(file, claudeJson)?.held === held;
      });
      if (!same) for (const file of changed) read.delete(path.resolve(file));
      return same;
    },
  };
}
