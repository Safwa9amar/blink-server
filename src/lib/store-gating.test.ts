import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyLookupAccess, canSeeStore, filterVisibleByStore, type AccessMap } from "./store-gating";

const access: AccessMap = new Map([
  ["pub", "public"],
  ["own", "owner"],
  ["mem", "member"],
  ["pen", "pending"],
  ["blk", "blocked"],
  ["non", "none"],
]);

describe("store gating", () => {
  it("canSeeStore follows canSeeCatalog and defaults to visible", () => {
    for (const id of ["pub", "own", "mem", "unknown"]) assert.equal(canSeeStore(access, id), true, id);
    for (const id of ["pen", "blk", "non"]) assert.equal(canSeeStore(access, id), false, id);
  });

  it("filterVisibleByStore drops rows of locked stores", () => {
    const rows = [{ s: "pub" }, { s: "non" }, { s: "mem" }, { s: "blk" }];
    assert.deepEqual(filterVisibleByStore(rows, (r) => r.s, access), [{ s: "pub" }, { s: "mem" }]);
  });

  it("applyLookupAccess locks products of stores without access", () => {
    const out = applyLookupAccess(
      [
        { id: "a", store_id: "mem", price: 100, blink_price: 90, is_available: true },
        { id: "b", store_id: "non", price: 100, blink_price: 90, is_available: true },
      ],
      access
    );
    assert.equal(out[0].price, 100);
    assert.equal(out[1].price, null);
    assert.equal(out[1].is_available, false);
  });
});
