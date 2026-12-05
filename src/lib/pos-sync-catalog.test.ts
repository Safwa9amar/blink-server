import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adjustOutcome,
  canWriteCatalog,
  categoryDeletePayload,
  categorySavePayload,
  conflictOutcome,
  productCreatePayload,
  productDeletePayload,
  productFieldValues,
  productUpdatePayload,
  rejectWithIssue,
  stockAdjustPayload,
} from "./pos-sync-catalog";

const id = "c0000000-0000-4000-8000-000000000001";

describe("payloads", () => {
  it("product.create needs a client id, a title and a barcode", () => {
    assert.equal(productCreatePayload.safeParse({ product_id: id, title: "Milk", barcodes: ["111"], pos_price: 110 }).success, true);
    assert.equal(productCreatePayload.safeParse({ product_id: id, title: "Milk", barcodes: [], pos_price: 110 }).success, false);
  });
  it("product.update carries what the till saw and what it wants, and refuses an empty edit", () => {
    assert.equal(productUpdatePayload.safeParse({ product_id: id, base: { pos_price: 110 }, changes: { pos_price: 120 } }).success, true);
    assert.equal(productUpdatePayload.safeParse({ product_id: id, base: {}, changes: {} }).success, false);
    assert.equal(productUpdatePayload.safeParse({ product_id: id, base: {}, changes: { stock: 5 } }).success, false, "stock is never edited");
  });
  it("stock.adjust is a difference with a reason; an absolute stock cannot be sent", () => {
    assert.equal(stockAdjustPayload.safeParse({ product_id: id, direction: "in", qty: 3, sub_reason: "found", unit_cost: 80 }).success, true);
    assert.equal(stockAdjustPayload.safeParse({ product_id: id, direction: "out", qty: 1, sub_reason: "damaged" }).success, true);
    assert.equal(stockAdjustPayload.safeParse({ product_id: id, direction: "out", qty: 1, sub_reason: "found" }).success, false);
    assert.equal(stockAdjustPayload.safeParse({ product_id: id, direction: "in", qty: 3, sub_reason: "found", set_to: 12 }).success, false);
    assert.equal(stockAdjustPayload.safeParse({ product_id: id, direction: "in", qty: 0, sub_reason: "found" }).success, false);
  });
  it("category payloads", () => {
    assert.equal(categorySavePayload.safeParse({ name: "Dairy", rename_from: "Milk products" }).success, true);
    assert.equal(categoryDeletePayload.safeParse({ name: "" }).success, false);
    assert.equal(productDeletePayload.safeParse({ product_id: id, base: { title: "Milk" } }).success, true);
  });
});

describe("rules", () => {
  it("only the owner and a manager write the catalog", () => {
    assert.deepEqual([null, "manager", "cashier", "repair"].map((r) => canWriteCatalog(r as never)), [true, true, false, false]);
  });
  it("reads a product row the way the screens compare it", () => {
    const v = productFieldValues({
      title: "Milk", description: null, brand: "", category: "Dairy", barcode: "111", barcodes: [{ code: "222", created_at: "2" }, { code: "111", created_at: "1" }],
      price: "120.00", pos_price: "110.00", cost_price: null, min_stock: "2.000", sale_unit: "EACH", production_date: null, expiry_date: "2026-12-30", is_available: true, photos: ["a.jpg"], image: "",
    });
    assert.deepEqual(v, {
      title: "Milk", description: null, brand: "", category: "Dairy", barcodes: ["111", "222"], pos_price: 110, online_price: 120, cost_price: null,
      min_stock: 2, sale_unit: "each", production_date: null, expiry_date: "2026-12-30", is_available: true, image: "a.jpg",
    });
  });
});

describe("outcomes", () => {
  it("an edit with conflicts is a review item with both values, and says what was applied", () => {
    const o = conflictOutcome("product", { id, title: "Milk" }, [{ field: "pos_price", base: 110, mine: 120, theirs: 130 }], ["title"]);
    assert.equal(o.status, "review");
    assert.deepEqual(o.issues!.map((i) => [i.kind, i.severity, i.details.entity, i.details.entity_id]), [["edit_conflict", "review", "product", id]]);
    assert.deepEqual((o.issues![0].details.fields as unknown[]).length, 1);
    assert.deepEqual((o.result as { applied: string[] }).applied, ["title"]);
  });
  it("an edit without conflicts is applied", () => {
    assert.equal(conflictOutcome("product", { id, title: "Milk" }, [], ["title"]).status, "applied");
  });
  it("a refusal always comes with a review item and its own group", () => {
    const o = rejectWithIssue("op-1", "product.update", "product_not_found", "Product not found.", { title: "Milk" });
    assert.equal(o.status, "rejected");
    assert.deepEqual(o.issues![0], { kind: "operation_refused", severity: "rejected", details: { group: "op-1", op_kind: "product.update", code: "product_not_found", error: "Product not found.", title: "Milk" } });
    assert.deepEqual(o.result, { group: "op-1" });
  });
  it("a stock adjustment on a repeat is applied quietly; an arrival past zero is not flagged", () => {
    assert.equal(adjustOutcome({ duplicate: true }).status, "applied");
    assert.deepEqual(adjustOutcome({ duplicate: false, id: "m1", qty_after: -2 }).issues, []);
  });
});
