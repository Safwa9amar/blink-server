import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canSeePromotion, filterVisiblePromotions } from "./promotion-gating";
import type { AccessMap } from "./store-gating";

const access: AccessMap = new Map([
  ["open", "public"],
  ["mine", "member"],
  ["locked", "none"],
  ["blk", "blocked"],
]);

describe("promotion gating", () => {
  it("shows storeless promotions and those of visible stores only", () => {
    assert.equal(canSeePromotion({ store_id: null }, access), true);
    assert.equal(canSeePromotion({}, access), true);
    assert.equal(canSeePromotion({ store_id: "open" }, access), true);
    assert.equal(canSeePromotion({ store_id: "mine" }, access), true);
    assert.equal(canSeePromotion({ store_id: "locked" }, access), false);
    assert.equal(canSeePromotion({ store_id: "blk" }, access), false);
  });
  it("filters a list", () => {
    const rows = [{ id: 1, store_id: "locked" }, { id: 2, store_id: null }, { id: 3, store_id: "mine" }];
    assert.deepEqual(filterVisiblePromotions(rows, access).map((r) => r.id), [2, 3]);
  });
});
