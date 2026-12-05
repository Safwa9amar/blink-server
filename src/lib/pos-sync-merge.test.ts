import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sameValue, splitEdit, unchangedSince } from "./pos-sync-merge";

describe("sameValue", () => {
  it("treats null, undefined and empty text as the same nothing", () => {
    assert.equal(sameValue("text", null, ""), true);
    assert.equal(sameValue("money", undefined, null), true);
    assert.equal(sameValue("text", "a", "a "), false);
  });
  it("never turns text into a number: barcodes, phones and codes with leading zeros differ", () => {
    assert.equal(sameValue("text", "012345678905", "0012345678905"), false);
    assert.equal(sameValue("text", "0550123456", "550123456"), false);
    assert.equal(sameValue("text", "007", "7"), false);
    assert.equal(sameValue("list", ["012345678905"], ["0012345678905"]), false);
  });
  it("compares money to the cent, quantities to 3 decimals, lists in order", () => {
    assert.equal(sameValue("money", 10, "10.00"), true);
    assert.equal(sameValue("money", 110, "110.00"), true);
    assert.equal(sameValue("money", 10, "10.01"), false);
    assert.equal(sameValue("quantity", 2.5004, 2.5), true);
    assert.equal(sameValue("quantity", 2.5, 2.6), false);
    assert.equal(sameValue("number", "4.5", 4.5), true);
    assert.equal(sameValue("list", ["1", "2"], ["1", "2"]), true);
    assert.equal(sameValue("list", ["1", "2"], ["2", "1"]), false);
    assert.equal(sameValue("boolean", true, true), true);
    assert.equal(sameValue("boolean", true, false), false);
  });
  it("compares dates by day", () => {
    assert.equal(sameValue("date", "2026-12-05", "2026-12-05T10:00:00Z"), true);
  });
});

describe("splitEdit", () => {
  const fields = { title: "text", pos_price: "money", category: "text" } as const;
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
    assert.deepEqual(unchangedSince({ title: "text", category: "text" } as const, { title: "Milk", category: "" }, { title: "Milk", category: null }), { ok: true });
  });
  it("lists what changed", () => {
    const r = unchangedSince({ title: "text", category: "text" } as const, { title: "Milk 1L", category: "" }, { title: "Milk" });
    assert.equal(r.ok, false);
    assert.deepEqual(r.ok ? [] : r.fields, [{ field: "title", base: "Milk", theirs: "Milk 1L" }]);
  });
});
