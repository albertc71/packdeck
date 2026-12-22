// Intent: PACK-575 lesson 4 - after a switch or a file change only the changed parts are sent, with version numbers and
// a full reload as the fallback, so an old state never shows as current.
// Rule 1 (bounded check and seeded property test): putting a change onto the snapshot it was made from gives exactly the
//   snapshot it was made for, down to the order of names, and leaves every unchanged part the same object.
// Rule 2 (bounded check): in every order of library changes, requests, late or lost answers and engine restarts, a reader
//   shows only whole states the library really had, never goes back to an older one, and one more request brings it up to date.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyChange,
  changeBetween,
  createSnapshotHolder,
  createSnapshotSource,
  type FullSnapshot,
  type PartialSnapshot,
  type SnapshotStamp,
} from "../src/snapshot-parts.ts";

const SCALE = Math.max(1, Number(process.env.PACKDECK_PROPERTY_SCALE ?? 1));

// deepStrictEqual ignores the order of names, which the panel shows, so exactness is compared on text that keeps it.
const written = (value: unknown) => JSON.stringify(value, (_name, item) => item === undefined ? "(undefined)" : item);
const sent = <T>(value: T): T => structuredClone(value);

test("bounded check: every pair of lists up to 3 rows long, drawn from 6 rows, turns into exactly the second list", () => {
  const rows = [
    { name: "tdd", on: true },
    { name: "tdd", on: false },
    { on: true, name: "tdd" },
    { name: "review", on: true },
    { name: "review", on: undefined },
    "a warning",
  ];
  let lists: unknown[][] = [[]];
  let longest: unknown[][] = [[]];
  for (let length = 1; length <= 3; length++) {
    longest = longest.flatMap((list) => rows.map((row) => [...list, row]));
    lists = [...lists, ...longest];
  }
  assert.equal(lists.length, 259);
  const texts = lists.map(written);
  lists.forEach((before, from) => lists.forEach((after, to) => {
    const change = changeBetween(before, after);
    assert.equal(change === null, from === to, `${texts[from]} to ${texts[to]} is a change only when they differ`);
    const got = written(applyChange(before, sent(change)));
    if (got !== texts[to]) assert.fail(`${texts[from]} to ${texts[to]} gave ${got}`);
  }));
});

function makeRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (limit: number) => Math.floor(next() * limit);
  return { int, pick: <T>(values: readonly T[]) => values[int(values.length)], chance: (share: number) => next() < share };
}

test(`property test (seed 5754, ${2000 * SCALE} cases): any two library-shaped values, one edited into the other, match exactly`, () => {
  const rng = makeRng(5754);
  const names = ["id", "key", "name", "harness", "on", "files", "__proto__", "constructor", "0", "", "é"];
  const leaves = [null, undefined, true, false, 0, -0, 1.5, "", "tdd", "/skills/tdd", "line\nbreak", "__proto__"];
  const value = (depth: number): unknown => {
    const kind = depth === 0 ? 0 : rng.int(3);
    if (kind === 0) return rng.pick(leaves);
    if (kind === 1) return Array.from({ length: rng.int(6) }, () => value(depth - 1));
    return Object.fromEntries(Array.from({ length: rng.int(5) }, () => [rng.pick(names), value(depth - 1)]));
  };
  const edited = (item: unknown, depth: number): unknown => {
    if (rng.chance(0.15)) return value(depth);
    if (Array.isArray(item)) {
      const rows = item.map((row) => rng.chance(0.3) ? edited(row, depth - 1) : row);
      if (rows.length && rng.chance(0.3)) rows.splice(rng.int(rows.length), 1);
      if (rng.chance(0.3)) rows.splice(rng.int(rows.length + 1), 0, value(Math.max(0, depth - 1)));
      if (rows.length && rng.chance(0.3)) rows.push(rows.splice(rng.int(rows.length), 1)[0]);
      if (rows.length && rng.chance(0.1)) rows.push(rows[0]);
      return rows;
    }
    if (item === null || typeof item !== "object") return item;
    const entries = Object.entries(item).map(([name, part]) => [name, rng.chance(0.4) ? edited(part, depth - 1) : part]);
    if (rng.chance(0.1)) entries.reverse();
    return Object.fromEntries(entries);
  };
  let changed = 0;
  for (let index = 0; index < 2000 * SCALE; index++) {
    const before = value(4);
    const after = sent(edited(before, 4));
    const beforeText = written(before);
    const change = changeBetween(before, after);
    const got = applyChange(before, sent(change));
    assert.deepStrictEqual(got, after, `case ${index}`);
    assert.equal(written(got), written(after), `case ${index} keeps the order of names`);
    assert.equal(written(before), beforeText, `case ${index} leaves the held value as it was`);
    if (change) changed++;
  }
  assert.ok(changed > 500 * SCALE, `${changed} cases held a real change`);
});

test("one switched skill leaves every other row and part the same object, and its change stays small", () => {
  const skills = Array.from({ length: 400 }, (_, index) => ({ name: `skill-${index}`, path: `/skills/skill-${index}`, on: true }));
  const before = { installed: skills, tags: { "skill-1": ["writing"] }, packs: [{ id: "matt", title: "Matt" }] };
  const after = sent(before);
  after.installed[200].on = false;
  const change = sent(changeBetween(before, after));
  const got = applyChange(before, change) as typeof before;
  assert.ok(got.tags === before.tags && got.packs === before.packs);
  assert.ok(got.installed !== before.installed && got.installed[200] !== before.installed[200]);
  assert.ok(got.installed.every((row, index) => index === 200 || row === before.installed[index]));
  assert.ok(JSON.stringify(change).length < 200, JSON.stringify(change));
});

type Library = { installed: Array<{ name: string; on: boolean }>; tags: Record<string, number>; packs: string[] };
// Neighbouring states differ in some parts and share others, so parts of two states put together match neither.
const library = (state: number): Library => ({
  installed: [{ name: "tdd", on: state % 2 === 0 }, { name: "review", on: true }],
  tags: { tdd: state },
  packs: state % 4 < 2 ? ["matt"] : ["matt", "pstack"],
});

test("bounded check: every order of up to 7 events shows only whole states, never an older one, and catches up", () => {
  const LENGTH = 7;
  const states = Array.from({ length: LENGTH + 1 }, (_, state) => written(library(state)));
  type Answer = FullSnapshot<Library> | PartialSnapshot;
  const events = ["library changes", "panel asks", "engine answers", "oldest answer arrives", "newest answer arrives", "answer is lost", "answer misses the tray", "engine restarts"] as const;
  let orders = 0;
  let merged = 0;
  let refused = 0;

  // Runs one order from a panel and a tray that hold the first state, or nothing yet, and returns whether its last event
  // could happen.
  const run = (order: number[], opened: boolean): boolean => {
    const story = () => (opened ? "" : "nothing held, ") + order.map((event) => events[event]).join(", ");
    let state = 0;
    let session = 0;
    let engine = createSnapshotSource<Library>("engine-0");
    let asked: Array<SnapshotStamp | null> = [];
    const travelling: Answer[] = [];
    const reader = (name: string) => {
      const holder = createSnapshotHolder<Library>();
      let shown = 0;
      const show = (snapshot: Library) => {
        const at = states.indexOf(written(snapshot));
        if (at < 0) assert.fail(`the ${name} showed a mix of states after: ${story()}`);
        if (at < shown) assert.fail(`the ${name} showed state ${at} after state ${shown}: ${story()}`);
        shown = at;
      };
      const take = (answer: Answer) => {
        const snapshot = holder.take(sent(answer));
        if (snapshot) {
          if ("changes" in answer && answer.changes) merged++;
          return show(snapshot);
        }
        refused++;
        const full = holder.take(sent(engine.answer(library(state), null)));
        assert.ok(full, "the full snapshot is always taken");
        show(full);
      };
      return { take, since: holder.since, shown: () => shown };
    };
    const panel = reader("panel");
    const tray = reader("tray");
    if (opened) {
      const first = engine.answer(library(0), null);
      panel.take(first);
      tray.take(first);
    }
    for (const [index, event] of order.entries()) {
      const last = index === order.length - 1;
      if (event === 0) state++;
      else if (event === 1) asked.push(panel.since());
      else if (event === 2) {
        if (!asked.length) return !last;
        travelling.push(sent(engine.answer(library(state), asked.shift()!)));
      } else if (event === 7) {
        engine = createSnapshotSource<Library>(`engine-${++session}`);
        asked = [];
      } else if (event === 4) {
        // One engine's answers never overtake another's: the replacement starts only once the first has stopped.
        if (travelling.length < 2 || travelling[0].stamp.session !== travelling.at(-1)!.stamp.session) return !last;
        const answer = travelling.pop()!;
        panel.take(answer);
        tray.take(answer);
      } else {
        if (!travelling.length) return !last;
        const answer = travelling.shift()!;
        if (event !== 5) panel.take(answer);
        if (event === 3) tray.take(answer);
      }
    }
    const next = sent(engine.answer(library(state), panel.since()));
    panel.take(next);
    tray.take(next);
    assert.deepEqual([panel.shown(), tray.shown()], [state, state], `one more request shows the library as it is after: ${story()}`);
    return true;
  };

  const explore = (order: number[], opened: boolean) => {
    for (let event = 0; event < events.length; event++) {
      order.push(event);
      if (run(order, opened)) {
        orders++;
        if (order.length < LENGTH) explore(order, opened);
      }
      order.pop();
    }
  };
  explore([], true);
  explore([], false);
  // Without these the check could pass with every answer full, or with no answer ever refused.
  assert.ok(orders > 10_000 && merged > 1000 && refused > 100, `${orders} orders, ${merged} changes merged, ${refused} refused`);
});

test("an engine that later edits an object it handed out changes nothing already counted as sent", () => {
  const engine = createSnapshotSource<Library>("engine");
  const live = library(0);
  const first = sent(engine.answer(live, null)) as FullSnapshot<Library>;
  live.installed[0].on = false;
  const next = engine.answer(live, first.stamp);
  assert.deepEqual(next, {
    stamp: { session: "engine", version: 2 },
    from: 1,
    changes: { fields: [["installed", { rows: [{ edit: 0, change: { fields: [["on", { put: false }]] } }, { take: [1, 1] }] }]] },
  });
});
