import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { priceStoreOrder, type CustomerPack } from "./pack-pricing";
import { priceProductLines, productStockUsage, type OrderableProduct } from "./product-pricing";

const products: OrderableProduct[] = [
  { id: "p-bread", title: "Bread", price: 25 },
  { id: "p-milk", title: "Milk", price: "110.50" },
  { id: "p-tomato", title: "Tomato", price: 120, sold_by: "weight" },
];

describe("priceProductLines", () => {
  it("uses the live price and product title for a line with product_id", () => {
    const r = priceProductLines([{ product_id: "p-bread", name: "old name", quantity: 2, unit_price: 25 }], products);
    assert.ok(r.ok);
    assert.deepEqual(r.lines, [
      { product_id: "p-bread", name: "Bread", quantity: 2, unit_price: 25, sold_by: "unit" },
    ]);
  });

  it("409s a moved price with the current state, listing only offending lines", () => {
    const r = priceProductLines(
      [
        { product_id: "p-bread", name: "Bread", quantity: 1, unit_price: 25 },
        { product_id: "p-milk", name: "Milk", quantity: 1, unit_price: 1 },
      ],
      products
    );
    assert.deepEqual(r, {
      ok: false,
      reason: "changed",
      products: [{ product_id: "p-milk", name: "Milk", price: 110.5, available: true }],
    });
  });

  it("409s a product that is gone or unavailable with price null", () => {
    const r = priceProductLines([{ product_id: "p-gone", name: "Cheese", quantity: 1, unit_price: 50 }], products);
    assert.deepEqual(r, {
      ok: false,
      reason: "changed",
      products: [{ product_id: "p-gone", name: "Cheese", price: null, available: false }],
    });
  });

  it("charges a legacy line (no product_id) the live price by title and stores the id", () => {
    const r = priceProductLines([{ name: "Milk", quantity: 2, unit_price: 1 }], products);
    assert.ok(r.ok);
    assert.deepEqual(r.lines, [
      { product_id: "p-milk", name: "Milk", quantity: 2, unit_price: 110.5, sold_by: "unit" },
    ]);
  });

  it("errors on a legacy line matching no product", () => {
    const r = priceProductLines([{ name: "Unknown", quantity: 1, unit_price: 10 }], products);
    assert.deepEqual(r, { ok: false, reason: "unavailable", name: "Unknown" });
  });

  it("accepts decimal kg on a weight product and stores how it is sold", () => {
    const r = priceProductLines([{ product_id: "p-tomato", name: "Tomato", quantity: 1.5, unit_price: 120 }], products);
    assert.ok(r.ok);
    assert.deepEqual(r.lines, [
      { product_id: "p-tomato", name: "Tomato", quantity: 1.5, unit_price: 120, sold_by: "weight" },
    ]);
  });

  it("refuses decimals on a by-the-piece product, and under 0.05 kg", () => {
    const piece = priceProductLines([{ product_id: "p-bread", name: "Bread", quantity: 1.5, unit_price: 25 }], products);
    assert.ok(!piece.ok && piece.reason === "quantity" && piece.product_id === "p-bread");
    const tiny = priceProductLines([{ product_id: "p-tomato", name: "Tomato", quantity: 0.01, unit_price: 120 }], products);
    assert.ok(!tiny.ok && tiny.reason === "quantity");
  });

  it("refuses decimal pack quantities, but a changed price wins over a bad quantity", () => {
    const pack = priceProductLines([{ name: "Pack", quantity: 1.5, unit_price: 99, pack_id: "pk" }], products);
    assert.ok(!pack.ok && pack.reason === "quantity" && pack.product_id === undefined);
    const both = priceProductLines([{ product_id: "p-bread", name: "Bread", quantity: 1.5, unit_price: 1 }], products);
    assert.ok(!both.ok && both.reason === "changed");
  });

  it("leaves pack lines untouched", () => {
    const line = { name: "Pack", quantity: 1, unit_price: 99, pack_id: "pk" };
    const r = priceProductLines([line], products);
    assert.ok(r.ok);
    assert.deepEqual(r.lines, [line]);
  });
});

describe("product + pack subtotal", () => {
  const pack = {
    id: "pk",
    name: "Salad pack",
    price: 200,
    free_delivery: false,
    items: [],
  } as unknown as CustomerPack;

  it("sums server prices and ignores client-sent unit prices on legacy lines", () => {
    const priced = priceProductLines(
      [
        { name: "Bread", quantity: 2, unit_price: 1 },
        { product_id: "p-milk", name: "x", quantity: 1, unit_price: 110.5 },
        { name: "Salad pack", quantity: 1, unit_price: 200, pack_id: "pk" },
      ],
      products
    );
    assert.ok(priced.ok);
    const r = priceStoreOrder(priced.lines, [pack], 150);
    assert.ok(r.ok);
    assert.equal(r.subtotal, 360.5);
    assert.equal(r.delivery_fee, 150);
    assert.deepEqual(r.items[0], {
      name: "Bread",
      quantity: 2,
      unit_price: 25,
      product_id: "p-bread",
      sold_by: "unit",
    });
  });

  it("rounds each decimal-kg line to cents before summing", () => {
    const priced = priceProductLines(
      [
        { product_id: "p-tomato", name: "Tomato", quantity: 0.333, unit_price: 120 },
        { product_id: "p-tomato", name: "Tomato", quantity: 0.333, unit_price: 120 },
      ],
      products
    );
    assert.ok(priced.ok);
    const r = priceStoreOrder(priced.lines, [], 0);
    assert.ok(r.ok);
    assert.equal(r.subtotal, 79.92); // 2 × round(39.96)
  });

  it("has no client money field to trust: subtotal comes from the lines only", () => {
    const priced = priceProductLines([{ name: "Bread", quantity: 1, unit_price: 0 }], products);
    assert.ok(priced.ok);
    const r = priceStoreOrder(priced.lines, [], 100);
    assert.ok(r.ok);
    assert.equal(r.subtotal, 25);
  });
});

describe("productStockUsage", () => {
  it("sums product lines by id and skips pack lines", () => {
    const usage = productStockUsage([
      { product_id: "a", quantity: 2 },
      { product_id: "a", quantity: 1 },
      { quantity: 5 },
      { pack_id: "pk", quantity: 1 },
    ]);
    assert.deepEqual([...usage], [["a", 3]]);
  });

  it("adds decimal kg without float drift", () => {
    const usage = productStockUsage([
      { product_id: "a", quantity: 0.1 },
      { product_id: "a", quantity: 0.2 },
    ]);
    assert.deepEqual([...usage], [["a", 0.3]]);
  });
});
