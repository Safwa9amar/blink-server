import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { invoiceCreatePayload, invoiceUniqueViolation, invoiceUpdateColumns, invoiceUpdatePayload, tillInvoiceRow } from "./pos-sync-invoices";
import { posSettingsBody } from "../validators/pos-settings";
import { posCustomerBodySchema } from "../validators/pos-customers";
import { customerColumns } from "./pos-customer-write";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const base = () => ({
  invoice_id: uuid(1),
  sale_id: uuid(2),
  number: "FA26-2-00001",
  issued_at: "2026-12-09T10:00:00.000Z",
  customer_id: null,
  customer: { name: " Acme ", address: "", phone: null, nif: "123", nis: null, rc: null, ai: null },
  payment_mode: "cash",
  stamp: 0,
  totals: { ht: 100, vat: 19, vat_rate: 19, ttc: 119 },
  note: null,
});

describe("invoice.create payload", () => {
  it("accepts and normalises", () => {
    const r = invoiceCreatePayload.parse(base());
    assert.equal(r.customer.name, "Acme");
    assert.equal(r.customer.address, null);
    assert.equal(r.customer.nif, "123");
  });
  it("rejects bad input", () => {
    for (const bad of [
      { ...base(), number: "" },
      { ...base(), number: "x".repeat(41) },
      { ...base(), payment_mode: "bitcoin" },
      { ...base(), stamp: -1 },
      { ...base(), extra: 1 },
      { ...base(), customer: { ...base().customer, name: "" } },
      { ...base(), customer: { ...base().customer, nif: "x".repeat(41) } },
      { ...base(), totals: { ...base().totals, vat_rate: 101 } },
    ]) assert.ok(!invoiceCreatePayload.safeParse(bad).success);
  });
});

describe("invoice.update payload", () => {
  it("is partial and writes only named columns", () => {
    const p = invoiceUpdatePayload.parse({ invoice_id: uuid(1), note: "hi", stamp: 5 });
    assert.deepEqual(invoiceUpdateColumns(p), { note: "hi", stamp: 5 });
    assert.ok(!invoiceUpdatePayload.safeParse({ invoice_id: uuid(1), number: "X" }).success);
  });
});

describe("unique violation mapping", () => {
  const e = (m: string) => ({ code: "23505", message: `duplicate key value violates unique constraint "${m}"` });
  it("maps constraints to codes", () => {
    assert.equal(invoiceUniqueViolation(e("pos_invoices_sale_key")), "sale_already_invoiced");
    assert.equal(invoiceUniqueViolation(e("pos_invoices_number_key")), "invoice_number_taken");
    assert.equal(invoiceUniqueViolation(e("pos_invoices_pkey")), "invoice_id_taken");
    assert.equal(invoiceUniqueViolation({ code: "42P01", message: "x" }), null);
  });
});

describe("pull row", () => {
  it("maps numbers and nulls", () => {
    const r = tillInvoiceRow({ id: "a", sale_id: "b", number: "n", issued_at: "t", customer: {}, payment_mode: "cash", stamp: "1.50", totals: {}, updated_at: "u" });
    assert.equal(r.stamp, 1.5);
    assert.equal(r.customer_id, null);
    assert.equal(r.note, null);
  });
});

describe("settings and customer additions", () => {
  it("settings keys", () => {
    assert.ok(posSettingsBody.safeParse({ tax_id3_label: "a", tax_id4_value: "b", invoice_prefix: "FA-26", stamp_mode: "cash", stamp_rate: 1, stamp_min: 5, stamp_max: null }).success);
    for (const bad of [{ invoice_prefix: "toolongprefix" }, { invoice_prefix: "a b" }, { stamp_mode: "x" }, { stamp_rate: 101 }, { stamp_min: -1 }]) assert.ok(!posSettingsBody.safeParse(bad).success);
  });
  it("customer tax ids", async () => {
    assert.ok(posCustomerBodySchema.safeParse({ name: "a", nif: "1", ai: null }).success);
    assert.ok(!posCustomerBodySchema.safeParse({ name: "a", rc: "x".repeat(41) }).success);
    assert.deepEqual(await customerColumns({ nif: " ", nis: " 9 " as any }), { nif: null, nis: "9" });
  });
});
