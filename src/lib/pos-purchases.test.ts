import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aggregateReceipts,
  canModifyOrder,
  canReverseDirectPurchase,
  mapPurchaseError,
  markupPrice,
  orderTotal,
  remainingQuantity,
  statusAfterReceipt,
} from "./pos-purchases";

test("orderTotal rounds per line, fractional quantities", () => {
  assert.equal(orderTotal([{ quantity: 10.5, cost_price: 80 }, { quantity: 3, cost_price: 0.1 }]), 840.3);
  assert.equal(orderTotal([{ quantity: 3, cost_price: 1.005 }]), 3.03);
});

test("aggregateReceipts merges duplicates and drops non-positive", () => {
  assert.deepEqual(
    aggregateReceipts([
      { item_id: "a", received_now: 4 },
      { item_id: "a", received_now: 0.25 },
      { item_id: "b", received_now: 0 },
      { item_id: "c", received_now: -1 },
    ]),
    [{ item_id: "a", received_now: 4.25 }]
  );
});

test("remaining + status after receipt", () => {
  assert.equal(remainingQuantity({ quantity: 10.5, received_quantity: 4.25 }), 6.25);
  assert.equal(statusAfterReceipt([{ quantity: 2, received_quantity: 2 }, { quantity: 1, received_quantity: 0.5 }]), "partially_received");
  assert.equal(statusAfterReceipt([{ quantity: 2, received_quantity: 2 }]), "completed");
});

test("canModifyOrder only for untouched pending", () => {
  assert.equal(canModifyOrder("pending", [{ received_quantity: 0 }]), true);
  assert.equal(canModifyOrder("pending", [{ received_quantity: 1 }]), false);
  assert.equal(canModifyOrder("completed", []), false);
});

test("canReverseDirectPurchase refuses when sold down", () => {
  const stock = new Map([["p", 1]]);
  assert.deepEqual(canReverseDirectPurchase([{ product_id: "p", quantity: 3 }, { product_id: "p", quantity: 2 }], stock), {
    ok: false, product_id: "p", stock: 1, needed: 5,
  });
  assert.deepEqual(canReverseDirectPurchase([{ product_id: "p", quantity: 1 }], stock), { ok: true });
});

test("markupPrice is cost x 1.2 to the cent", () => {
  assert.equal(markupPrice(3.33), 4);
  assert.equal(markupPrice(90), 108);
});

test("mapPurchaseError parses SQL codes", () => {
  assert.equal(mapPurchaseError("code:over_receive:Rice")?.message, "Cannot receive more items than ordered for Rice.");
  assert.equal(mapPurchaseError("code:stock_too_low:Rice:1.000:5.000")?.status, 409);
  assert.equal(mapPurchaseError("some db error"), null);
});
