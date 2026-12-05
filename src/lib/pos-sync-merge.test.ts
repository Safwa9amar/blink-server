import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sameValue, splitEdit, unchangedSince } from "./pos-sync-merge";

describe("sameValue", () => {
  it("treats null, undefined and empty text as the same nothing", () => {
    assert.equal(sameValue(null, ""), true);
    assert.equal(sameValue(undefined, null), true);
    assert.equal(sameValue("a", "a "), false);
  });
  it("compares numbers to the cent / the gram and arrays in order", () => {
    assert.equal(sameValue(110, "110.00"), true);
    assert.equal(sameValue(2.5004, 2.5), true);
    assert.equal(sameValue(2.5, 2.6), false);
    assert.equal(sameValue(["1", "2"], ["1", "2"]), true);
    assert.equal(sameValue(["1", "2"], ["2", "1"]), false);
  });
  it("compares dates by day", () => {
    assert.equal(sameValue("2026-12-05", "2026-12-05T10:00:00Z"), true);
  });
});

describe("splitEdit", () => {
  const fields = ["title", "pos_price", "category"] as const;
  it("applies a field nobody changed since the till saw it", () => {
    const r = splitEdit(fields, { title: "Milk", pos_price: 110, category: "" }, { pos_price: 110 }, { pos_price: 120 });
    assert.deepEqual(r.apply, { pos_price: 120 });
    assert.deepEqual(r.conflicts, []);
  });
  it("keeps the server value when it changed, and reports both values", () => {
    const r = splitEdit(fields, { title: "Milk", pos_price: 130, category: "" }, { pos_price: 110 }, { pos_price: 120 });
    assert.deepEqual(r.apply, {});
    assert.deepEqual(r.conflicts, [{ field: "pos_price", base: 110, mine: 120, theirs: 130 }]);
  });
  it("is not a conflict when the server already has the new value", () => {
    const r = splitEdit(fields, { title: "Milk", pos_price: 120, category: "" }, { pos_price: 110 }, { pos_price: 120 });
    assert.deepEqual(r.apply, {});
    assert.deepEqual(r.conflicts, []);
    assert.deepEqual(r.same, ["pos_price"]);
  });
  it("splits several fields independently and ignores fields it does not know", () => {
    const r = splitEdit(fields, { title: "Whole milk", pos_price: 110, category: "Dairy" }, { title: "Milk", category: "" }, { title: "Milk 1L", category: "Dairy" } as never);
    assert.deepEqual(r.apply, {});
    assert.deepEqual(r.conflicts.map((c) => c.field), ["title"]);
    assert.deepEqual(r.same, ["category"]);
    assert.deepEqual(splitEdit(fields, { title: "a" } as never, {} as never, { nope: 1 } as never).apply, {});
  });
});

describe("unchangedSince", () => {
  it("is ok when every field the till knew is still the same", () => {
    assert.deepEqual(unchangedSince(["title", "category"], { title: "Milk", category: "" }, { title: "Milk", category: null }), { ok: true });
  });
  it("lists what changed", () => {
    const r = unchangedSince(["title", "category"], { title: "Milk 1L", category: "" }, { title: "Milk" });
    assert.equal(r.ok, false);
    assert.deepEqual(r.ok ? [] : r.fields, [{ field: "title", base: "Milk", theirs: "Milk 1L" }]);
  });
});
