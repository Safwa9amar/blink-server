import assert from "node:assert/strict";
import { test } from "node:test";
import { ADJUST_IN_REASONS, ADJUST_OUT_REASONS, isWeighedUnit, marginPct } from "./pos-inventory";

test("margin is profit over sell price, rounded to 1 decimal; unknown cost → null", () => {
  assert.equal(marginPct(200, 150), 25);
  assert.equal(marginPct(3, 1), 66.7);
  assert.equal(marginPct(200, null), null);
  assert.equal(marginPct(0, 10), null);
});

test("adjustment reasons", () => {
  assert.deepEqual(ADJUST_IN_REASONS, ["found", "customer_return", "opening", "correction"]);
  assert.deepEqual(ADJUST_OUT_REASONS, ["damaged", "lost", "expired", "theft", "own_use", "correction"]);
});

test("weighed units", () => {
  assert.equal(isWeighedUnit("kg"), true);
  assert.equal(isWeighedUnit("each"), false);
  assert.equal(isWeighedUnit(null), false);
});
