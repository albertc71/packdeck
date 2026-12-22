import assert from "node:assert/strict";
import test from "node:test";
import { compare } from "../desktop/scripts/measure/readings.mjs";

// Intent, from the request for the speed check: compare two versions in one run instead of using a fixed time limit.
// The numbers are real readings of the app on a busy computer, in round order, in milliseconds and bytes.
test("the speed check names a slower version when every round agrees, however uneven the computer", () => {
  // The after version waited 400 ms longer in each snapshot. The slowest before reading is above four after readings.
  const result = compare([627, 2008, 1505, 864, 445, 879], [2521, 2040, 1510, 1401, 1890, 1681]);
  assert.equal(result.verdict, "higher");
  assert.equal(result.before, 871.5);
  assert.equal(result.after, 1785.5);
  assert.equal(result.change, 914);
});

test("the speed check does not call the same code slower or faster", () => {
  assert.equal(compare([2168, 866, 751, 1444, 1354, 1101], [1604, 1673, 707, 1162, 1688, 1612]).verdict, "no clear difference");
  const sent = [453584, 453903, 453584, 453903, 453584, 453903];
  assert.equal(compare(sent, sent).verdict, "same");
});
