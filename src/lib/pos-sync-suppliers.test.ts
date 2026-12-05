import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  findSameName,
  overpaidIssue,
  paymentCreatePayload,
  paymentDeletePayload,
  paymentUpdatePayload,
  supplierChangesSchema,
  supplierCreatePayload,
  supplierDeletePayload,
  supplierFieldValues,
  supplierUpdatePayload,
} from "./pos-sync-suppliers";

const id = "d0000000-0000-4000-8000-000000000001";
const pid = "f2000000-0000-4000-8000-000000000001";

describe("supplier payloads", () => {
  it("create needs a client id, a name and a phone", () => {
    assert.equal(supplierCreatePayload.safeParse({ supplier_id: id, name: "Acme", phone: "0550" }).success, true);
    assert.equal(supplierCreatePayload.safeParse({ supplier_id: id, name: "Acme" }).success, false);
  });
  it("update carries what the till saw; the balance can never be sent", () => {
    assert.equal(supplierUpdatePayload.safeParse({ supplier_id: id, base: { phone: "1" }, changes: { phone: "2" } }).success, true);
    assert.equal(supplierUpdatePayload.safeParse({ supplier_id: id, base: {}, changes: { balance: 0 } }).success, false);
    assert.equal(supplierUpdatePayload.safeParse({ supplier_id: id, base: {}, changes: {} }).success, false);
    assert.equal(supplierDeletePayload.safeParse({ supplier_id: id, base: { name: "Acme" } }).success, true);
  });
  it("the same checks serve keep-mine", () => {
    assert.equal(supplierChangesSchema.safeParse({ phone: "2" }).success, true);
    assert.equal(supplierChangesSchema.safeParse({ balance: 3 }).success, false);
    assert.equal(supplierChangesSchema.safeParse({}).success, false);
  });
  it("payments: positive amount, client id", () => {
    assert.equal(paymentCreatePayload.safeParse({ payment_id: pid, supplier_id: id, amount: 30 }).success, true);
    assert.equal(paymentCreatePayload.safeParse({ payment_id: pid, supplier_id: id, amount: 0 }).success, false);
    assert.equal(paymentUpdatePayload.safeParse({ payment_id: pid, amount: 10, notes: null }).success, true);
    assert.equal(paymentDeletePayload.safeParse({ payment_id: pid }).success, true);
  });
});

describe("supplier rules", () => {
  it("reads a row the way the till compares it", () => {
    const v = supplierFieldValues({ name: "Acme", contact_name: null, email: "", phone: "0550", status: "active", contract_start_date: "2026-01-02T00:00:00+00:00", monthly_supply_quota: "100.00", quality_rating: 4, balance: "70" });
    assert.equal(v.name, "Acme");
    assert.equal(v.contract_start_date, "2026-01-02");
    assert.equal(v.monthly_supply_quota, 100);
    assert.equal("balance" in v, false);
  });
  it("finds a supplier with the same name, ignoring case and spaces", () => {
    assert.equal(findSameName([{ id: "x", name: "Acme  Foods" }, { id: "y", name: "Other" }], " acme foods ")?.id, "x");
    assert.equal(findSameName([{ id: "x", name: "Acme" }], "Acmé"), undefined);
  });
  it("flags a balance that went below zero", () => {
    assert.deepEqual(overpaidIssue("Acme", -30, "s1")!.details, { entity_id: "s1", name: "Acme", balance: -30 });
    assert.equal(overpaidIssue("Acme", 0, "s1"), null);
  });
});

describe("supplierCreateOutcome", () => {
  it("created, merged (with an info item), and repeats", async () => {
    const { supplierCreateOutcome } = await import("./pos-sync-suppliers");
    assert.deepEqual(supplierCreateOutcome({ supplier_id: id, created: true }, "Acme"), { status: "applied", result: { supplier_id: id } });
    const m = supplierCreateOutcome({ supplier_id: id, merged: true, supplier_name: "Acme" }, "acme ");
    assert.equal(m.status, "applied");
    assert.equal(m.issues?.[0].kind, "supplier_merged");
    assert.deepEqual(supplierCreateOutcome({ supplier_id: id, merged: true, duplicate: true }, "x"), { status: "applied", result: { supplier_id: id, duplicate: true, merged: true } });
    assert.equal(supplierCreateOutcome({ supplier_id: id, duplicate: true }, "x").issues, undefined);
  });
});
