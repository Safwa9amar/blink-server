import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  daysUntil,
  normalizeBarcodes,
  normalizeSaleUnit,
  productBarcodes,
  searchTerm,
  splitProductBarcodes,
  stockLevel,
  tillPrice,
  toPosProduct,
} from "./pos-catalog";

const row = {
  id: "p1",
  title: "Rice",
  price: "100.00",
  pos_price: null,
  cost_price: "60.00",
  stock: "7.500",
  min_stock: "2.000",
  sale_unit: "kg",
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-02T00:00:00Z",
  barcode: "111",
  barcodes: [{ code: "AAA", created_at: "2" }, { code: "111", created_at: "1" }],
};

describe("pos catalog", () => {
  it("till price = pos_price else price", () => {
    assert.equal(tillPrice(null, 100), 100);
    assert.equal(tillPrice(90, 100), 90);
    assert.equal(tillPrice(0, 100), 0);
  });
  it("normalizes units case-insensitively", () => {
    assert.equal(normalizeSaleUnit("KG"), "kg");
    assert.equal(normalizeSaleUnit(" Each "), "each");
    assert.equal(normalizeSaleUnit("lb"), null);
  });
  it("dedupes barcodes, primary first", () => {
    assert.deepEqual(normalizeBarcodes([" 1 ", "", "2", "1"]), ["1", "2"]);
    assert.deepEqual(productBarcodes("111", ["AAA", "111"]), ["111", "AAA"]);
  });
  it("stock level: 0 min = no alert; at min is low", () => {
    assert.equal(stockLevel(0, 5), "out");
    assert.equal(stockLevel(3, 0), "ok");
    assert.equal(stockLevel(5, 5), "low");
    assert.equal(stockLevel(6, 5), "ok");
  });
  it("counts days to expiry", () => {
    const now = new Date("2026-11-29T20:00:00Z");
    assert.equal(daysUntil("2026-11-29", now), 0);
    assert.equal(daysUntil("2026-12-09", now), 10);
    assert.equal(daysUntil("2026-11-27", now), -2);
  });
  it("maps a row; hides cost from cashiers", () => {
    const owner = toPosProduct(row, { showCost: true });
    assert.equal(owner.price, 100);
    assert.equal(owner.online_price, 100);
    assert.equal(owner.cost_price, 60);
    assert.equal(owner.stock, 7.5);
    assert.equal(owner.sale_unit, "kg");
    assert.deepEqual(owner.barcodes, ["111", "AAA"]);
    const cashier = toPosProduct({ ...row, pos_price: 90 }, { showCost: false });
    assert.equal(cashier.price, 90);
    assert.equal(cashier.online_price, 100);
    assert.equal(cashier.cost_price, null);
  });
  it("sanitizes search terms for PostgREST or()", () => {
    assert.equal(searchTerm("a,b(c)%d"), "a b c d");
  });
});

describe("splitProductBarcodes", () => {
  it("separates unit and carton codes, primary first", () => {
    const r = splitProductBarcodes("111", [
      { code: "999", created_at: "2", is_pack: true },
      { code: "222", created_at: "3", is_pack: false },
      { code: "111", created_at: "1" },
    ]);
    assert.deepEqual(r, { barcodes: ["111", "222"], pack_barcodes: ["999"] });
    assert.deepEqual(splitProductBarcodes("", null), { barcodes: [], pack_barcodes: [] });
  });
  it("toPosProduct exposes the new fields", () => {
    const p = toPosProduct({ id: "p", title: "x", price: 10, pos_price: 9, pack_qty: "6", pack_price: "50", price_2: null, price_3: "7", cost_price: null, stock: 1, min_stock: 0, sale_unit: "each", created_at: "", updated_at: "", barcode: "1", barcodes: [{ code: "9", is_pack: true }] }, { showCost: false });
    assert.deepEqual([p.barcodes, p.pack_barcodes, p.pack_qty, p.pack_price, p.price_2, p.price_3], [["1"], ["9"], 6, 50, null, 7]);
  });
});
