import assert from "node:assert/strict";
import test from "node:test";
import { parseConcurrency } from "./run-tests.mjs";

test("the runner runs four files at once unless PACKDECK_TEST_CONCURRENCY overrides it", () => {
  assert.equal(parseConcurrency(undefined), 4);
  assert.equal(parseConcurrency("1"), 1);
  assert.equal(parseConcurrency("12"), 12);
  for (const value of ["", "0", "-1", "1.5", "2e1", " 2", "2 ", "2x", "Infinity", "9007199254740992"]) {
    assert.throws(() => parseConcurrency(value), /PACKDECK_TEST_CONCURRENCY/, JSON.stringify(value));
  }
});
