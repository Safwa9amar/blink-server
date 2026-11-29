import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crossedLowStock, LOW_STOCK, lowStockThreshold } from "./low-stock";

describe("low stock", () => {
  it("uses min_stock when set, else the default", () => {
    assert.equal(lowStockThreshold(0), LOW_STOCK);
    assert.equal(lowStockThreshold(null), LOW_STOCK);
    assert.equal(lowStockThreshold("12.500"), 12.5);
  });
  it("alerts only when stock crosses the threshold", () => {
    assert.equal(crossedLowStock(6, 5, 5), true);
    assert.equal(crossedLowStock(5, 3, 5), false);
    assert.equal(crossedLowStock(20, 21, 5), false);
    assert.equal(crossedLowStock(5.5, 4.75, 5), true);
  });
});
