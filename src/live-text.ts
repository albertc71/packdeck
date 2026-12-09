import type { OnText } from "./types.ts";

// The most of one kind kept while a Send runs; text past it is dropped from the live view only, never from the
// reply the route returns.
const LIVE_LIMIT = 1024 * 1024;

export interface LiveRead {
  reply: string;
  thinking: string;
  // Where the next read starts: the lengths of the two texts, in UTF-16 units, as kept.
  end: { reply: number; thinking: number };
}

// What a running Send has written so far, read in pieces by offset so each poll carries only what is new. Pieces
// are cut only at the ends of what the route sent, so joining every piece read gives back the text exactly.
export function liveText() {
  const kept = { reply: "", thinking: "" };
  return {
    push: ((text, kind) => {
      const key = kind === "thinking" ? "thinking" : "reply";
      if (kept[key].length < LIVE_LIMIT) kept[key] += text.slice(0, LIVE_LIMIT - kept[key].length);
    }) as OnText,
    read(since: { reply?: number; thinking?: number } = {}): LiveRead {
      const from = (value: number | undefined) => (Number.isInteger(value) && value! > 0 ? value! : 0);
      return {
        reply: kept.reply.slice(from(since.reply)),
        thinking: kept.thinking.slice(from(since.thinking)),
        end: { reply: kept.reply.length, thinking: kept.thinking.length },
      };
    },
    reply: () => kept.reply,
    thinking: () => kept.thinking,
  };
}
