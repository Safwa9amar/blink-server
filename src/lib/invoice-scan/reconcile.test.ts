import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyPack,
  boxFromWordIds,
  checkLinesTotal,
  digitsAgree,
  normalizeDate,
  parseAmount,
  parsePackSize,
  rawKey,
  reconcile,
  reconcileLine,
} from "./reconcile";
import type { AiInvoice, AiLine, OcrWord } from "./types";

const word = (id: number, text: string, x: number, y = 0.1, page = 0, w = 0.1, h = 0.02): OcrWord => ({
  id, page, text, box: { page, x, y, w, h },
});
const byId = (ws: OcrWord[]) => new Map(ws.map((w) => [w.id, w]));
const aiLine = (o: Partial<AiLine> = {}): AiLine => ({
  raw_name: "Coca 1L", barcode: null, quantity: 2, unit_price: 100, line_total: 200,
  word_ids: [], quantity_ids: [], unit_price_ids: [], line_total_ids: [], ...o,
});

describe("parseAmount", () => {
  const cases: [string, number | null][] = [
    ["1500", 1500], ["1 500,00", 1500], ["1.500,00", 1500], ["1,500.00", 1500], ["1 500,00 DA", 1500],
    ["1,500", 1500], ["12,5", 12.5], ["12.50", 12.5], ["0,75", 0.75], ["1.234.567", 1234567],
    ["٣٥٠", 350], ["٣٥٠٫٥", 350.5], ["abc", null], ["", null], ["250 دج", 250], ["12.345", 12345],
  ];
  for (const [input, want] of cases) it(JSON.stringify(input), () => assert.equal(parseAmount(input), want));
});

describe("parsePackSize", () => {
  const cases: [string, number][] = [
    ["COCA PK×6", 6], ["Lait CRT 12", 12], ["Eau x24", 24], ["Eau 1.5L x6", 6], ["عصير علبة 6", 6],
    ["Jus carton x 12", 12], ["Savon", 1], ["Eau 1.5L", 1], ["Coca x1", 1], ["Pate 500g", 1],
    ["Biscuit 12 x pk", 12], ["Huile x1.5L", 1], ["Lait PK6", 6], ["ref box 5000", 1],
  ];
  for (const [input, want] of cases) it(input, () => assert.equal(parsePackSize(input), want));
  it("null / empty", () => {
    assert.equal(parsePackSize(null), 1);
    assert.equal(parsePackSize(""), 1);
  });
});

describe("applyPack", () => {
  it("quantity x pack, price / pack", () => {
    assert.deepEqual(applyPack(4, 600, 6), { unit_quantity: 24, unit_cost: 100 });
    assert.deepEqual(applyPack(3, 100, 3), { unit_quantity: 9, unit_cost: 33.33 });
    assert.deepEqual(applyPack(null, null, 6), { unit_quantity: null, unit_cost: null });
    assert.deepEqual(applyPack(2, 50, 1), { unit_quantity: 2, unit_cost: 50 });
  });
});

describe("boxFromWordIds", () => {
  const ws = [word(1, "a", 0.1), word(2, "b", 0.3), word(3, "c", 0.5, 0.4, 1)];
  it("unions the words", () => {
    assert.deepEqual(boxFromWordIds([1, 2], byId(ws)), { page: 0, x: 0.1, y: 0.1, w: 0.3, h: 0.02 });
  });
  it("uses the page holding most ids", () => {
    assert.equal(boxFromWordIds([1, 2, 3], byId(ws))?.page, 0);
  });
  it("null when nothing is known", () => {
    assert.equal(boxFromWordIds([9], byId(ws)), null);
    assert.equal(boxFromWordIds([], byId(ws)), null);
    assert.equal(boxFromWordIds(undefined, byId(ws)), null);
  });
});

describe("digitsAgree", () => {
  const ws = [word(1, "1", 0.1), word(2, "500,00", 0.2)];
  it("same number across words", () => assert.equal(digitsAgree(1500, [1, 2], byId(ws)), true));
  it("different digits flag", () => assert.equal(digitsAgree(1600, [1, 2], byId(ws)), false));
  it("nothing to compare is not a disagreement", () => {
    assert.equal(digitsAgree(1500, [], byId(ws)), true);
    assert.equal(digitsAgree(null, [1], byId(ws)), true);
    assert.equal(digitsAgree(1500, [1, 2], new Map()), true);
    assert.equal(digitsAgree(1500, [1], byId([word(1, "xx", 0.1)])), true);
  });
});

describe("reconcileLine", () => {
  it("consistent line has no flags", () => {
    const l = reconcileLine(aiLine(), 0, new Map());
    assert.equal(l.id, "l1");
    assert.deepEqual(l.flags, []);
    assert.equal(l.unit_quantity, 2);
    assert.equal(l.unit_cost, 100);
  });
  it("total_mismatch beyond 1 DA, not within", () => {
    assert.deepEqual(reconcileLine(aiLine({ line_total: 250 }), 0, new Map()).flags, ["total_mismatch"]);
    assert.deepEqual(reconcileLine(aiLine({ line_total: 200.8 }), 0, new Map()).flags, []);
  });
  it("derives unit price from total and quantity", () => {
    const l = reconcileLine(aiLine({ unit_price: null, line_total: 300, quantity: 3 }), 1, new Map());
    assert.equal(l.unit_price, 100);
    assert.equal(l.id, "l2");
  });
  it("derives a whole quantity from total / price and marks it unsure", () => {
    const l = reconcileLine(aiLine({ quantity: null, unit_price: 50, line_total: 150 }), 0, new Map());
    assert.equal(l.quantity, 3);
    assert.ok(l.flags.includes("qty_unsure"));
  });
  it("pack conversion", () => {
    const l = reconcileLine(aiLine({ raw_name: "Eau PK×6", quantity: 4, unit_price: 600, line_total: 2400 }), 0, new Map());
    assert.equal(l.pack_size, 6);
    assert.equal(l.unit_quantity, 24);
    assert.equal(l.unit_cost, 100);
  });
  it("unreadable", () => {
    const l = reconcileLine(aiLine({ raw_name: " ", quantity: null, unit_price: null, line_total: null }), 0, new Map());
    assert.ok(l.flags.includes("unreadable"));
  });
  it("OCR disagreement flags quantity and price", () => {
    const ws = [word(1, "5", 0.1), word(2, "900", 0.2)];
    const l = reconcileLine(aiLine({ quantity_ids: [1], unit_price_ids: [2], line_total: null, quantity: 2, unit_price: 100 }), 0, byId(ws));
    assert.ok(l.flags.includes("qty_unsure"));
    assert.ok(l.flags.includes("price_unsure"));
  });
  it("box from word ids", () => {
    const l = reconcileLine(aiLine({ word_ids: [1] }), 0, byId([word(1, "x", 0.2)]));
    assert.deepEqual(l.box, { page: 0, x: 0.2, y: 0.1, w: 0.1, h: 0.02 });
  });
});

describe("checkLinesTotal", () => {
  const lines = [
    { quantity: 2, unit_price: 100, line_total: 200 },
    { quantity: 1, unit_price: 50, line_total: null },
  ];
  it("sums lines, matches HT or TTC", () => {
    assert.deepEqual(checkLinesTotal(lines, { total_ht: 250, total_ttc: 297.5 }), { lines_total: 250, lines_match_total: true });
    assert.deepEqual(checkLinesTotal(lines, { total_ht: null, total_ttc: 250.5 }), { lines_total: 250, lines_match_total: true });
    assert.equal(checkLinesTotal(lines, { total_ht: 300, total_ttc: 357 }).lines_match_total, false);
  });
  it("null without totals", () => assert.equal(checkLinesTotal(lines, { total_ht: null, total_ttc: null }).lines_match_total, null));
});

describe("normalizeDate", () => {
  it("accepts ISO and day-first", () => {
    assert.equal(normalizeDate("2026-09-18"), "2026-09-18");
    assert.equal(normalizeDate("18/09/2026"), "2026-09-18");
    assert.equal(normalizeDate("5.1.26"), "2026-01-05");
    assert.equal(normalizeDate("١٨/٠٩/٢٠٢٦"), "2026-09-18");
  });
  it("rejects impossible dates", () => {
    assert.equal(normalizeDate("2026-02-31"), null);
    assert.equal(normalizeDate("hello"), null);
    assert.equal(normalizeDate(null), null);
  });
});

describe("rawKey", () => {
  it("folds case, accents, punctuation", () => {
    assert.equal(rawKey("  Café-Crème  PK×6 "), "cafe creme pk 6");
    assert.equal(rawKey("COCA   cola"), rawKey("coca cola"));
  });
});

describe("reconcile (whole invoice)", () => {
  const ai: AiInvoice = {
    is_invoice: true,
    supplier: { name: " ETS Salim ", tax_id: "0012345", rc: null, phone: "0555 12 34 56", word_ids: [1] },
    invoice_number: { value: "F-12", word_ids: [2] },
    invoice_date: { value: "05/12/2026", word_ids: [] },
    totals: { total_ht: 250, total_tva: 47.5, total_ttc: 297.5, tva_rate: 19, amount_paid: null, word_ids: [3] },
    lines: [aiLine(), aiLine({ raw_name: "Lait", quantity: 1, unit_price: 50, line_total: 50 })],
  };
  const ws = [word(1, "ETS", 0.1), word(2, "F-12", 0.5), word(3, "297,50", 0.8, 0.9)];
  it("builds header, lines and checks", () => {
    const r = reconcile(ai, ws);
    assert.equal(r.header.supplier_name, "ETS Salim");
    assert.equal(r.header.invoice_date, "2026-12-05");
    assert.ok(r.header.boxes.supplier && r.header.boxes.invoice_number && r.header.boxes.totals);
    assert.equal(r.header.boxes.invoice_date, undefined);
    assert.equal(r.lines.length, 2);
    assert.equal(r.lines_total, 250);
    assert.equal(r.lines_match_total, true);
  });
});
