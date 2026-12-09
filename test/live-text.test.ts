// Intent: PACK-163's rule that reading a running Send's text by offsets gives back exactly what the route sent, in
// order, however the reads fall between the pieces and whatever characters the pieces hold.
import assert from "node:assert/strict";
import test from "node:test";
import { liveText } from "../src/live-text.ts";

// A fixed-seed generator, so a failure names a case that runs the same again.
function generator(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % below;
  };
}

// The shapes real replies take: ASCII, accented letters, CJK, emoji above U+FFFF, and a line break.
const PARTS = ["a", "word ", "héllo", "日本語", "🙂", "\n", "{\"k\":1}", "😀🙂"];

test("reading a Send's live text by offsets joins back to exactly the text the route sent, for every read schedule", () => {
  const next = generator(163);
  for (let round = 0; round < 300; round += 1) {
    const live = liveText();
    const sent = { reply: "", thinking: "" };
    const got = { reply: "", thinking: "" };
    let end = { reply: 0, thinking: 0 };
    const steps = 1 + next(40);
    for (let step = 0; step < steps; step += 1) {
      if (next(3) > 0) {
        const kind = next(4) === 0 ? "thinking" : "reply";
        let piece = "";
        for (let n = next(4); n >= 0; n -= 1) piece += PARTS[next(PARTS.length)];
        sent[kind] += piece;
        live.push(piece, kind);
      } else {
        const read = live.read(end);
        got.reply += read.reply;
        got.thinking += read.thinking;
        end = read.end;
      }
    }
    const last = live.read(end);
    got.reply += last.reply;
    got.thinking += last.thinking;
    assert.deepEqual(got, sent, `round ${round}`);
    assert.deepEqual(last.end, { reply: sent.reply.length, thinking: sent.thinking.length });
  }
});

test("a read from an offset at or past the end of the text gives nothing", () => {
  const live = liveText();
  live.push("héllo 🙂", "reply");
  assert.deepEqual(live.read({ reply: 8, thinking: 0 }).reply, "");
  assert.deepEqual(live.read({ reply: 500, thinking: 7 }), { reply: "", thinking: "", end: { reply: 8, thinking: 0 } });
});
