import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { posCreateScanBody, posPhoneScanBody, posSaveScanBody } from "../../validators/pos-invoice-scans";
import { parseDuplicate } from "./save-errors";

const uuid = "11111111-1111-4111-8111-111111111111";
const line = { product: { type: "existing", product_id: uuid }, quantity: 2, cost_price: 10, update_cost: true };
const page = "data:image/jpeg;base64," + "A".repeat(40);

describe("posCreateScanBody", () => {
  it("1..5 pages, upload|camera only", () => {
    assert.ok(posCreateScanBody.safeParse({ pages: [page], source: "upload" }).success);
    assert.ok(!posCreateScanBody.safeParse({ pages: [], source: "upload" }).success);
    assert.ok(!posCreateScanBody.safeParse({ pages: Array(6).fill(page), source: "camera" }).success);
    assert.ok(!posCreateScanBody.safeParse({ pages: [page], source: "phone" }).success);
  });
  it("phone body has no source", () => {
    assert.ok(posPhoneScanBody.safeParse({ pages: [page] }).success);
  });
});

describe("posSaveScanBody", () => {
  it("accepts a supplier purchase with an existing supplier", () => {
    assert.ok(posSaveScanBody.safeParse({ kind: "supplier", supplier_id: uuid, invoice_date: "2026-12-05", payment: { mode: "full" }, lines: [line] }).success);
  });
  it("accepts a new supplier and a direct purchase", () => {
    assert.ok(posSaveScanBody.safeParse({ kind: "supplier", new_supplier: { name: "X", phone: "055" }, lines: [line] }).success);
    assert.ok(posSaveScanBody.safeParse({ kind: "direct", vendor_name: null, lines: [line] }).success);
  });
  it("supplier kind needs a supplier", () => {
    assert.ok(!posSaveScanBody.safeParse({ kind: "supplier", lines: [line] }).success);
  });
  it("partial payment needs an amount", () => {
    assert.ok(!posSaveScanBody.safeParse({ kind: "supplier", supplier_id: uuid, payment: { mode: "partial" }, lines: [line] }).success);
    assert.ok(posSaveScanBody.safeParse({ kind: "supplier", supplier_id: uuid, payment: { mode: "partial", amount: 50 }, lines: [line] }).success);
  });
  it("lines: 1..300, positive quantity, cost >= 0, product union", () => {
    const base = { kind: "direct" };
    assert.ok(!posSaveScanBody.safeParse({ ...base, lines: [] }).success);
    assert.ok(!posSaveScanBody.safeParse({ ...base, lines: Array(301).fill(line) }).success);
    assert.ok(!posSaveScanBody.safeParse({ ...base, lines: [{ ...line, quantity: 0 }] }).success);
    assert.ok(!posSaveScanBody.safeParse({ ...base, lines: [{ ...line, cost_price: -1 }] }).success);
    assert.ok(!posSaveScanBody.safeParse({ ...base, lines: [{ ...line, product: { type: "new", title: " " } }] }).success);
    assert.ok(posSaveScanBody.safeParse({ ...base, lines: [{ ...line, product: { type: "new", title: "Savon", pos_price: 90 } }] }).success);
    assert.ok(posSaveScanBody.safeParse({ ...base, lines: [{ ...line, product: { type: "library", library_id: uuid } }] }).success);
    assert.ok(!posSaveScanBody.safeParse({ ...base, lines: [{ ...line, product: { type: "existing", product_id: "nope" } }] }).success);
  });
  it("date must be YYYY-MM-DD", () => {
    assert.ok(!posSaveScanBody.safeParse({ kind: "direct", invoice_date: "05/12/2026", lines: [line] }).success);
  });
});

describe("parseDuplicate (SQL error -> 409 body)", () => {
  it("parses kind, id, date and an invoice number containing colons", () => {
    assert.deepEqual(parseDuplicate(`code:duplicate_invoice:supplier:${uuid}:2026-12-01:F:12/A`), {
      kind: "supplier", id: uuid, date: "2026-12-01", invoice_number: "F:12/A",
    });
  });
  it("ignores other errors", () => assert.equal(parseDuplicate("code:scan_not_ready"), null));
});
