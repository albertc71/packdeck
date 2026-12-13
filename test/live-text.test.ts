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

// Independent oracle for the cap rule: stop before the first code point whose UTF-8 bytes exceed cap, and accept no
// later characters once stopped.
function expectedKeep(pieces: string[], cap: number): { text: string; bytes: number } {
  let text = "";
  let bytes = 0;
  for (const piece of pieces) {
    for (const ch of piece) {
      const len = Buffer.byteLength(ch, "utf8");
      if (bytes + len > cap) return { text, bytes };
      text += ch;
      bytes += len;
    }
  }
  return { text, bytes };
}

test("reading a Send's live text by UTF-16 offsets joins back to the exact capped UTF-8 prefix, for every read schedule and cap", () => {
  const next = generator(163);
  for (let round = 0; round < 300; round += 1) {
    // Mix tight caps (0..80 bytes) with uncapped runs (1,000,000 bytes) so both capped and uncapped schedules are hit.
    const replyCap = round % 3 === 0 ? 1_000_000 : next(81);
    const thinkingCap = round % 4 === 0 ? 1_000_000 : next(49);
    const live = liveText(replyCap, thinkingCap);
    const sent = { reply: [] as string[], thinking: [] as string[] };
    const got = { reply: "", thinking: "" };
    let end = { reply: 0, thinking: 0 };
    const steps = 1 + next(40);
    for (let step = 0; step < steps; step += 1) {
      if (next(3) > 0) {
        const kind = next(4) === 0 ? "thinking" : "reply";
        let piece = "";
        for (let n = next(4); n >= 0; n -= 1) piece += PARTS[next(PARTS.length)];
        sent[kind].push(piece);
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
    const expectReply = expectedKeep(sent.reply, replyCap);
    const expectThinking = expectedKeep(sent.thinking, thinkingCap);
    assert.deepEqual(got, { reply: expectReply.text, thinking: expectThinking.text }, `round ${round} (caps ${replyCap}/${thinkingCap})`);
    assert.deepEqual(last.end, { reply: expectReply.text.length, thinking: expectThinking.text.length }, `round ${round} UTF-16 end`);
    assert.equal(last.replyBytes, expectReply.bytes, `round ${round} reply bytes`);
    assert.equal(last.thinkingBytes, expectThinking.bytes, `round ${round} thinking bytes`);
    assert.ok(last.replyBytes <= replyCap && last.thinkingBytes <= thinkingCap, `round ${round} within caps`);
  }
});

test("a read from an offset at or past the end of the text gives nothing", () => {
  const live = liveText(1000000, 1000000);
  live.push("héllo 🙂", "reply");
  assert.deepEqual(live.read({ reply: 8, thinking: 0 }).reply, "");
  assert.deepEqual(live.read({ reply: 500, thinking: 7 }), { reply: "", thinking: "", end: { reply: 8, thinking: 0 }, replyBytes: 11, thinkingBytes: 0 });
});

// Intent: PACK-163 review, the live buffers are capped in bytes and never keep half a character.
test("live text stops at its byte cap on a whole character, and thinking has its own cap", () => {
  const live = liveText(10, 5);
  live.push("héllo ", "reply");
  live.push("日本語", "reply");
  assert.equal(live.reply(), "héllo 日");
  assert.equal(live.read({ reply: 0, thinking: 0 }).replyBytes, 10);
  live.push("🙂🙂", "thinking");
  assert.equal(live.thinking(), "🙂");
  assert.equal(live.read({ reply: 0, thinking: 0 }).thinkingBytes, 4);
});

test("once a character does not fit the cap, later chunks cannot extend what was kept", () => {
  const live = liveText(7, 5);
  live.push("ab", "reply");
  live.push("日日", "reply");
  live.push("c", "reply");
  assert.equal(live.reply(), "ab日");
  live.push("🙂🙂", "thinking");
  live.push("x", "thinking");
  assert.equal(live.thinking(), "🙂");
});
