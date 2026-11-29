import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { countLowStock, isPendingMerchantOrder, navCountVisibility, OPEN_ORDER_STATUSES } from "./pos-nav";

describe("pos-nav", () => {
  it("counts only products at or below their own min_stock (not out, not untracked)", () => {
    assert.equal(
      countLowStock([
        { stock: 3, min_stock: 5 },
        { stock: 5, min_stock: 5 },
        { stock: 0, min_stock: 5 },
        { stock: 2, min_stock: 0 },
        { stock: "1.5", min_stock: "2" },
        { stock: 9, min_stock: 5 },
      ]),
      3
    );
  });
  it("treats a missing or pending merchant status as waiting for the merchant", () => {
    assert.equal(isPendingMerchantOrder(null), true);
    assert.equal(isPendingMerchantOrder("pending"), true);
    assert.equal(isPendingMerchantOrder("accepted"), false);
  });
  it("hides packs from cashier/repair and repairs from cashier", () => {
    assert.deepEqual(navCountVisibility(null), { packs: true, repairs: true });
    assert.deepEqual(navCountVisibility("manager"), { packs: true, repairs: true });
    assert.deepEqual(navCountVisibility("repair"), { packs: false, repairs: true });
    assert.deepEqual(navCountVisibility("cashier"), { packs: false, repairs: false });
  });
  it("lists the open order statuses", () => {
    assert.ok(OPEN_ORDER_STATUSES.includes("processing"));
    assert.ok(!(OPEN_ORDER_STATUSES as readonly string[]).includes("delivered"));
  });
});
