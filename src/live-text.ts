import type { OnText } from "./types.ts";

// The most of the AI's thinking kept for showing while a Send runs.
export const LIVE_THINKING_BYTES = 256 * 1024;

export interface LiveRead {
  reply: string;
  thinking: string;
  // Where the next read starts: the lengths of the two texts, in UTF-16 units, as kept.
  end: { reply: number; thinking: number };
  // How much of each is kept, in UTF-8 bytes, for sizes the panel shows.
  replyBytes: number;
  thinkingBytes: number;
}

// What a running Send has written so far, read in pieces by offset so each poll carries only what is new. Pieces
// are cut only at the ends of what the route sent, so joining every piece read gives back the text exactly. Each
// kind keeps at most its byte limit and never ends inside a character: the reply is held to the Send's own byte
// cap, so the live text is never more than the reply could be, and the thinking to LIVE_THINKING_BYTES.
export function liveText(replyLimit: number, thinkingLimit = LIVE_THINKING_BYTES) {
  const kept = { reply: "", thinking: "" };
  const bytes = { reply: 0, thinking: 0 };
  const limit = { reply: replyLimit, thinking: thinkingLimit };
  // Once a character does not fit, the field takes nothing more, so a later short chunk cannot extend the kept prefix
  // into text the route did not send in that order.
  const full = { reply: false, thinking: false };
  return {
    // The Send's own cap is known once its request is read, after the first status read could come.
    capReply: (bytesAllowed: number) => { limit.reply = bytesAllowed; },
    push: ((text, kind) => {
      const key = kind === "thinking" ? "thinking" : "reply";
      if (full[key]) return;
      let room = limit[key] - bytes[key];
      let take = "";
      for (const character of text) {
        const size = Buffer.byteLength(character, "utf8");
        if (size > room) { full[key] = true; break; }
        take += character;
        room -= size;
        bytes[key] += size;
      }
      kept[key] += take;
    }) as OnText,
    read(since: { reply?: number; thinking?: number } = {}): LiveRead {
      const from = (value: number | undefined) => (Number.isInteger(value) && value! > 0 ? value! : 0);
      return {
        reply: kept.reply.slice(from(since.reply)),
        thinking: kept.thinking.slice(from(since.thinking)),
        end: { reply: kept.reply.length, thinking: kept.thinking.length },
        replyBytes: bytes.reply,
        thinkingBytes: bytes.thinking,
      };
    },
    reply: () => kept.reply,
    thinking: () => kept.thinking,
  };
}
