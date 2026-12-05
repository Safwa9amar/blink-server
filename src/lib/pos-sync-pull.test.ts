import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PULL_PAGE, TOMBSTONE_MAX_PAGES, TOMBSTONE_PAGE, nextPage, tombstoneResync, tillProductRow, tillStaffRow } from "./pos-sync-pull";

describe("pos-sync-pull", () => {
  it("asks for another page only when this one is full", () => {
    const full = Array.from({ length: PULL_PAGE }, (_, i) => ({ id: `id-${i}` }));
    assert.equal(nextPage(full), `id-${PULL_PAGE - 1}`);
    assert.equal(nextPage(full.slice(1)), null);
    assert.equal(nextPage([]), null);
  });

  it("gives the till a product without any cost field", () => {
    const row = tillProductRow({
      id: "p1", title: "Milk", image: "", photos: ["a.jpg"], category: "Dairy", barcode: "111", price: 120, pos_price: 110,
      cost_price: 80, stock: "8.000", min_stock: 2, sale_unit: "EACH", updated_at: "2026-12-06T10:00:00Z",
      barcodes: [{ code: "222", created_at: "2026-01-02" }, { code: "111", created_at: "2026-01-01" }],
    });
    assert.deepEqual(row, {
      id: "p1", title: "Milk", image: "a.jpg", category: "Dairy", barcodes: ["111", "222"], price: 110,
      stock: 8, min_stock: 2, sale_unit: "each", updated_at: "2026-12-06T10:00:00Z",
    });
    assert.equal("cost_price" in row, false);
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
});
