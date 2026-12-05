import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aggregateUsual,
  isLow,
  paymentArg,
  paymentProblem,
  pickLastCosts,
  rankProducts,
  scanCode,
  sortLow,
  toPurchaseProduct,
} from "./pos-purchase-lookup";

describe("scanCode", () => {
  it("accepts 6-14 digits and folds Arabic-Indic digits", () => {
    assert.equal(scanCode("6130000123456"), "6130000123456");
    assert.equal(scanCode("٦١٣٠٠٠٠١٢٣٤٥٦"), "6130000123456");
    assert.equal(scanCode(" 123456 "), "123456");
  });
  it("rejects short, long and non-numeric text", () => {
    for (const s of ["12345", "123456789012345", "rice", "12 34 abc", "", null]) assert.equal(scanCode(s as any), null);
  });
});

describe("pickLastCosts", () => {
  it("keeps the newest cost per product, in any row order", () => {
    const m = pickLastCosts([
      { product_id: "a", cost_price: "10.00", bought_at: "2026-01-01T00:00:00Z" },
      { product_id: "a", cost_price: 12, bought_at: "2026-03-01T00:00:00Z" },
      { product_id: "a", cost_price: 11, bought_at: "2026-02-01T00:00:00Z" },
      { product_id: null, cost_price: 1, bought_at: "2026-02-01T00:00:00Z" },
    ]);
    assert.deepEqual(m.get("a"), { cost: 12, at: "2026-03-01T00:00:00Z" });
    assert.equal(m.size, 1);
  });
});

describe("toPurchaseProduct", () => {
  const row = { id: "p", title: "Rice", barcode: null, image: "x.png", photos: [], stock: "3.500", min_stock: "5.000", sale_unit: "kg", cost_price: "60.00", price: "100", pos_price: null };
  it("maps numerics, image and till price", () => {
    const p = toPurchaseProduct(row, { cost: 58, at: "t" });
    assert.deepEqual(p, { id: "p", title: "Rice", image_url: "x.png", barcode: "", stock: 3.5, min_stock: 5, sale_unit: "kg", cost_price: 60, pos_price: 100, last_cost_from_supplier: 58, last_bought_at: "t" });
    assert.equal(toPurchaseProduct(row).last_cost_from_supplier, null);
    assert.equal(toPurchaseProduct({ ...row, photos: ["p.jpg"] }).image_url, "p.jpg");
  });
});

describe("low stock", () => {
  const p = (title: string, stock: number, min_stock: number | null) => ({ title, stock, min_stock });
  it("isLow needs a min and stock below it", () => {
    assert.equal(isLow(p("a", 2, 5)), true);
    assert.equal(isLow(p("a", 5, 5)), false);
    assert.equal(isLow(p("a", 0, null)), false);
  });
  it("orders by most short", () => {
    const out = sortLow([p("a", 4, 5), p("b", 0, 10), p("c", 9, 5), p("d", 1, 5)]);
    assert.deepEqual(out.map((x) => x.title), ["b", "d", "a"]);
  });
});

describe("rankProducts", () => {
  it("exact > starts-with > word-start > contains, folds accents/digits", () => {
    const items = [
      { title: "Big Milk Box", barcode: "" },
      { title: "Milk", barcode: "" },
      { title: "Milkshake", barcode: "" },
      { title: "Oil", barcode: "" },
      { title: "Café", barcode: "" },
    ];
    assert.deepEqual(rankProducts("milk", items).map((x) => x.title), ["Milk", "Milkshake", "Big Milk Box"]);
    assert.deepEqual(rankProducts("cafe", items).map((x) => x.title), ["Café"]);
  });
  it("matches by barcode", () => {
    assert.equal(rankProducts("613000", [{ title: "X", barcode: "6130001" }]).length, 1);
  });
});

describe("aggregateUsual", () => {
  it("most frequent first, then most recent; last_qty from the newest line", () => {
    const out = aggregateUsual([
      { product_id: "a", quantity: 1, bought_at: "2026-01-01" },
      { product_id: "b", quantity: 5, bought_at: "2026-03-01" },
      { product_id: "a", quantity: 7, bought_at: "2026-02-01" },
      { product_id: "c", quantity: 2, bought_at: "2026-04-01" },
      { product_id: null, quantity: 9, bought_at: "2026-04-01" },
    ]);
    assert.deepEqual(out.map((x) => [x.product_id, x.times, x.last_qty]), [["a", 2, 7], ["c", 1, 2], ["b", 1, 5]]);
  });
});

describe("payment", () => {
  it("only partial is validated: 0 < amount <= total", () => {
    assert.equal(paymentProblem(undefined, 100), null);
    assert.equal(paymentProblem({ mode: "full" }, 100), null);
    assert.equal(paymentProblem({ mode: "credit" }, 100), null);
    assert.equal(paymentProblem({ mode: "partial", amount: 40 }, 100), null);
    assert.equal(paymentProblem({ mode: "partial", amount: 100 }, 100), null);
    assert.equal(paymentProblem({ mode: "partial", amount: 100.01 }, 100), "invalid_amount");
    assert.equal(paymentProblem({ mode: "partial", amount: 0 }, 100), "invalid_amount");
    assert.equal(paymentProblem({ mode: "partial" }, 100), "invalid_amount");
  });
  it("paymentArg defaults to credit and carries amount only for partial", () => {
    assert.deepEqual(paymentArg(undefined), { mode: "credit" });
    assert.deepEqual(paymentArg({ mode: "full", amount: 5 }), { mode: "full" });
    assert.deepEqual(paymentArg({ mode: "partial", amount: 40.004 }), { mode: "partial", amount: 40 });
  });
});
