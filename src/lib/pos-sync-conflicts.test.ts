import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mineFromIssue, mineProductValues } from "./pos-sync-conflicts";

describe("mineFromIssue", () => {
  it("collects the values the till typed from an edit_conflict item", () => {
    const r = mineFromIssue({ kind: "edit_conflict", resolved_at: null, details: { entity: "product", entity_id: "p1", fields: [{ field: "pos_price", base: 110, mine: 120, theirs: 130 }, { field: "title", base: "a", mine: "b", theirs: "c" }] } });
    assert.deepEqual(r, { ok: true, entity: "product", entityId: "p1", values: { pos_price: 120, title: "b" } });
  });
  it("refuses anything else, and an item already checked", () => {
    assert.equal(mineFromIssue({ kind: "price_differs", resolved_at: null, details: {} }).ok, false);
    assert.equal(mineFromIssue({ kind: "edit_conflict", resolved_at: "x", details: { entity: "product", entity_id: "p1", fields: [] } }).ok, false);
    assert.equal(mineFromIssue({ kind: "edit_conflict", resolved_at: null, details: { entity: "customer", entity_id: "p1", fields: [{ field: "a", mine: 1 }] } }).ok, false);
  });
});

describe("mineProductValues", () => {
  it("accepts editable product fields and refuses anything else", () => {
    assert.deepEqual(mineProductValues({ pos_price: 120, title: "b" }), { ok: true, values: { pos_price: 120, title: "b" } });
    assert.equal(mineProductValues({ stock: 5 }).ok, false, "stock is never written by keep-mine");
    assert.equal(mineProductValues({ pos_price: -1 }).ok, false);
    assert.equal(mineProductValues({}).ok, false);
  });
});
