import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildPrompt, parseAiInvoice } from "./extract-core";

describe("parseAiInvoice", () => {
  it("accepts the documented shape", () => {
    const r = parseAiInvoice({
      is_invoice: true,
      supplier: { name: "X", tax_id: null, rc: null, phone: null, word_ids: [1, 2] },
      invoice_number: { value: "12", word_ids: [3] },
      invoice_date: { value: "2026-12-05", word_ids: [] },
      totals: { total_ht: 100, total_tva: null, total_ttc: 119, tva_rate: 19, amount_paid: null, word_ids: [] },
      lines: [{ raw_name: "A", barcode: null, quantity: 1, unit_price: 100, line_total: 100, word_ids: [4], quantity_ids: [], unit_price_ids: [], line_total_ids: [] }],
    });
    assert.equal(r?.lines.length, 1);
    assert.deepEqual(r?.supplier.word_ids, [1, 2]);
  });
  it("coerces junk fields instead of failing", () => {
    const r = parseAiInvoice({ supplier: "oops", lines: [{ raw_name: 5, quantity: "2", word_ids: "x" }] });
    assert.equal(r?.supplier.name, null);
    assert.equal(r?.lines[0].raw_name, "");
    assert.equal(r?.lines[0].quantity, null);
    assert.deepEqual(r?.lines[0].word_ids, []);
    assert.equal(r?.is_invoice, true);
  });
  it("null for non-objects", () => {
    assert.equal(parseAiInvoice(null), null);
    assert.equal(parseAiInvoice("x"), null);
  });
});

describe("buildPrompt", () => {
  it("includes numbered words when present, else says there are none", () => {
    const withWords = buildPrompt([{ id: 1, page: 0, text: "Facture", box: { page: 0, x: 0, y: 0, w: 0.1, h: 0.1 } }]);
    assert.match(withWords, /\[1\]Facture/);
    assert.match(buildPrompt([]), /No OCR words are available/);
    assert.match(withWords, /day-first/);
    assert.match(withWords, /Do not invent/);
  });
});
