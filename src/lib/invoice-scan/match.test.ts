import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classify, cleanName, matchLine, matchSupplier, scoreProducts, type CatalogProduct, type SupplierRow } from "./match-core";

const prod = (id: string, title: string, o: Partial<CatalogProduct> = {}): CatalogProduct => ({
  id, title, brand: null, barcode: null, image: null, stock: 3, cost_price: 10, pos_price: 15, sale_unit: "each", ...o,
});
const catalog = [
  prod("p1", "Coca-Cola 1L"),
  prod("p2", "Coca-Cola 33cl"),
  prod("p3", "Lait Candia 1L"),
  prod("p4", "عصير رامي"),
  prod("p5", "Savon Lux", { brand: "Unilever" }),
];
const ctx = (extra: Partial<Parameters<typeof matchLine>[1]> = {}) => ({
  catalog,
  byId: new Map(catalog.map((p) => [p.id, p])),
  aliases: new Map<string, { product_id: string; pack_size: number }>(),
  barcodes: new Map<string, string>(),
  ...extra,
});

describe("cleanName", () => {
  it("drops pack hints, keeps sizes", () => {
    assert.equal(cleanName("COCA 1L PK×6"), "COCA 1L");
    assert.equal(cleanName("Eau minérale x24"), "Eau minérale");
    assert.equal(cleanName("Lait CRT 12"), "Lait");
    assert.equal(cleanName("Huile x1.5L"), "Huile x1.5L");
  });
});

describe("matchSupplier", () => {
  const sup: SupplierRow[] = [
    { id: "s1", name: "Ets Salim Distribution", phone: "0555 12 34 56", tax_id: "001234567890123", balance: 100 },
    { id: "s2", name: "Bensaid Gros", phone: "+213 661 00 00 01", tax_id: null, balance: 0 },
  ];
  it("tax id first (digits only)", () => {
    const m = matchSupplier({ supplier_name: "other", supplier_tax_id: "0012 3456 7890123", supplier_phone: "0661000001" }, sup);
    assert.equal(m?.supplier_id, "s1");
    assert.equal(m?.by, "tax_id");
    assert.equal(m?.balance, 100);
  });
  it("then phone (last 9 digits, any prefix)", () => {
    const m = matchSupplier({ supplier_name: "zzz", supplier_tax_id: null, supplier_phone: "0661 00 00 01" }, sup);
    assert.deepEqual([m?.supplier_id, m?.by], ["s2", "phone"]);
  });
  it("then name", () => {
    const m = matchSupplier({ supplier_name: "ETS SALIM distribution", supplier_tax_id: null, supplier_phone: null }, sup);
    assert.deepEqual([m?.supplier_id, m?.by], ["s1", "name"]);
  });
  it("short NIF / unrelated name do not match", () => {
    assert.equal(matchSupplier({ supplier_name: "Quincaillerie X", supplier_tax_id: "123", supplier_phone: "055" }, sup), null);
    assert.equal(matchSupplier({ supplier_name: null, supplier_tax_id: null, supplier_phone: null }, sup), null);
  });
});

describe("scoreProducts / classify", () => {
  it("clear winner is matched", () => {
    const s = scoreProducts("COCA COLA 1L PK×6", catalog);
    assert.equal(s[0].product.id, "p1");
    assert.equal(classify(s), "matched");
  });
  it("two close products need a check", () => {
    const s = scoreProducts("Coca-Cola", catalog);
    assert.ok(s.length >= 2);
    assert.equal(classify(s), "check");
  });
  it("nothing close is new", () => {
    const s = scoreProducts("Perceuse Bosch 500W", catalog);
    assert.equal(classify(s), "new");
  });
  it("handles arabic and typos", () => {
    assert.equal(scoreProducts("عصير رامي", catalog)[0].product.id, "p4");
    assert.equal(scoreProducts("lait candya 1l", catalog)[0].product.id, "p3");
  });
  it("at most 3 candidates, best first", () => {
    const s = scoreProducts("coca cola", catalog, 3);
    assert.ok(s.length <= 3);
    for (let i = 1; i < s.length; i++) assert.ok(s[i - 1].score >= s[i].score);
  });
  it("empty name scores nothing", () => assert.deepEqual(scoreProducts("  ", catalog), []));
});

describe("matchLine order: alias > barcode > search", () => {
  it("alias wins and carries its pack size", () => {
    const aliases = new Map([["coca pk 6", { product_id: "p2", pack_size: 6 }]]);
    const r = matchLine({ raw_name: "COCA PK×6", barcode: "123" }, ctx({ aliases, barcodes: new Map([["123", "p3"]]) }));
    assert.deepEqual([r.match.status, r.match.by, r.match.product?.id, r.alias_pack], ["matched", "alias", "p2", 6]);
  });
  it("barcode next", () => {
    const r = matchLine({ raw_name: "whatever", barcode: "123" }, ctx({ barcodes: new Map([["123", "p3"]]) }));
    assert.deepEqual([r.match.status, r.match.by, r.match.product?.id], ["matched", "barcode", "p3"]);
  });
  it("alias to a deleted product falls through to search", () => {
    const aliases = new Map([["lait candia 1l", { product_id: "gone", pack_size: 1 }]]);
    const r = matchLine({ raw_name: "Lait Candia 1L", barcode: null }, ctx({ aliases }));
    assert.deepEqual([r.match.by, r.match.product?.id], ["search", "p3"]);
  });
  it("unknown is new with no product", () => {
    const r = matchLine({ raw_name: "Perceuse Bosch", barcode: null }, ctx());
    assert.deepEqual([r.match.status, r.match.product, r.match.library, r.match.candidates], ["new", null, null, []]);
  });
  it("check lists candidates", () => {
    const r = matchLine({ raw_name: "Coca-Cola", barcode: null }, ctx());
    assert.equal(r.match.status, "check");
    assert.equal(r.match.product, null);
    assert.ok(r.match.candidates.length >= 2);
  });
});
