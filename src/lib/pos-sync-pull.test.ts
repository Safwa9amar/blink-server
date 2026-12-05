import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CATALOG_PULL_PAGE, costAccess, toCostRow, toLocalBatch, toLocalMovement } from "./pos-sync-catalog-pull";
import { PULL_PAGE, PULL_TABLES, TOMBSTONE_MAX_PAGES, TOMBSTONE_PAGE, nextPage, tombstoneResync, tillProductRow, tillStaffRow } from "./pos-sync-pull";

const productRow = {
  id: "p1", title: "Milk", image: "", photos: ["a.jpg"], category: "Dairy", barcode: "111", price: 120, pos_price: 110, cost_price: 80, stock: "8.000",
  min_stock: 2, sale_unit: "EACH", updated_at: "2026-12-06T10:00:00Z", created_at: "2026-01-01T00:00:00Z", description: "1 L", brand: "Candia",
  production_date: null, expiry_date: "2026-12-30", is_available: true, review_status: "approved", review_note: null, suggested_price: null,
  blink_price: 120, suggestion_status: null, library_product_id: null, barcodes: [{ code: "222", created_at: "2" }, { code: "111", created_at: "1" }],
};

describe("pos-sync-pull", () => {
  it("asks for another page only when this one is full", () => {
    const full = Array.from({ length: PULL_PAGE }, (_, i) => ({ id: `id-${i}` }));
    assert.equal(nextPage(full), `id-${PULL_PAGE - 1}`);
    assert.equal(nextPage(full.slice(1)), null);
    assert.equal(nextPage([]), null);
  });

  it("gives the till every editable field of a product and still no cost field", () => {
    const row = tillProductRow(productRow);
    assert.deepEqual(row, {
      id: "p1", title: "Milk", image: "a.jpg", category: "Dairy", barcodes: ["111", "222"], price: 110, stock: 8, min_stock: 2, sale_unit: "each", updated_at: "2026-12-06T10:00:00Z",
      description: "1 L", photos: ["a.jpg"], brand: "Candia", pos_price: 110, online_price: 120, blink_price: 120, production_date: null, expiry_date: "2026-12-30",
      is_available: true, review_status: "approved", review_note: null, suggested_price: null, suggestion_status: null, library_product_id: null, created_at: "2026-01-01T00:00:00Z",
    });
    assert.equal("cost_price" in row, false);
    assert.equal(JSON.stringify(row).includes("80"), false, "the cost value 80 must not appear anywhere in the till's row");
  });
  it("gives the till a staff member's PIN verifier only while they are active", () => {
    const row = { id: "s1", name: "Amine", role: "cashier", is_active: true, pin_hash: "scrypt$aa$bb", pin_failed_attempts: 3, updated_at: "u" };
    assert.deepEqual(tillStaffRow(row), { id: "s1", name: "Amine", role: "cashier", is_active: true, pin_verifier: "scrypt$aa$bb", updated_at: "u" });
    assert.equal(tillStaffRow({ ...row, is_active: false }).pin_verifier, null);
  });

  it("asks for a full resync only when the last allowed tombstone page is full", () => {
    assert.equal(tombstoneResync(1, 0), false);
    assert.equal(tombstoneResync(1, TOMBSTONE_PAGE), false); // more pages may follow
    assert.equal(tombstoneResync(TOMBSTONE_MAX_PAGES, TOMBSTONE_PAGE - 1), false);
    assert.equal(tombstoneResync(TOMBSTONE_MAX_PAGES, TOMBSTONE_PAGE), true);
  });

  it("builds a cost row from the product and the batch summary", () => {
    assert.deepEqual(
      toCostRow({ id: "p1", cost_price: "80.00", updated_at: "u" }, { avg_cost: "82.50", value_at_cost: "660", unknown_qty: "0", next_expiry: "2026-12-30" }),
      { id: "p1", last_cost: 80, avg_cost: 82.5, value_at_cost: 660, unknown_qty: 0, next_expiry: "2026-12-30", updated_at: "u" }
    );
    assert.deepEqual(toCostRow({ id: "p2", cost_price: null, updated_at: "u" }, undefined), { id: "p2", last_cost: null, avg_cost: null, value_at_cost: 0, unknown_qty: 0, next_expiry: null, updated_at: "u" });
  });
  it("shapes a batch and a movement for the till", () => {
    assert.deepEqual(
      toLocalBatch({ id: "b1", product_id: "p1", received_qty: "3", remaining_qty: "3", covered_qty: "0", unit_cost: "80", expiry_date: null, source: "adjustment", source_id: null, supplier_id: null, received_at: "r", updated_at: "u" }),
      { id: "b1", product_id: "p1", received_qty: 3, remaining_qty: 3, covered_qty: 0, unit_cost: 80, expiry_date: null, source: "adjustment", source_id: null, supplier_id: null, received_at: "r", updated_at: "u" }
    );
    const m = toLocalMovement({ id: "m1", product_id: "p1", qty_change: "-1", qty_before: "13", qty_after: "12", reason: "adjustment_out", sub_reason: "damaged", ref_type: null, ref_id: null, uncosted_qty: "0", unknown_cost_qty: "0", cost_total: "80", reversed_at: null, note: "x", staff_id: "s1", staff: { name: "Amine" }, created_at: "c", updated_at: "u" });
    assert.deepEqual([m.qty_change, m.staff_name, m.cost_total], [-1, "Amine", 80]);
  });
  it("cost tables are restricted to the owner and managers and are not part of the normal pull", () => {
    assert.deepEqual([null, "manager", "cashier", "repair"].map((r) => costAccess(r as never)), [true, true, false, false]);
    assert.deepEqual(PULL_TABLES.filter((t) => t.restricted).map((t) => t.name).sort(), ["product_costs", "stock_batches", "stock_movements"]);
    assert.ok(["categories", "id_aliases"].every((n) => PULL_TABLES.some((t) => t.name === n && !t.restricted)));
    assert.equal(new Set(PULL_TABLES.map((t) => t.name)).size, PULL_TABLES.length, "table names are unique");
  });
  it("the catalog tables page like the others", () => {
    assert.equal(CATALOG_PULL_PAGE, PULL_PAGE);
  });
});
