import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CUSTOMER_FIELDS,
  EXPENSE_FIELDS,
  canDo,
  customerCreateOutcome,
  customerCreatePayload,
  customerPaymentPayload,
  customerUpdatePayload,
  deleteSkipped,
  editOutcome,
  expenseUpdatePayload,
  normalizeCustomerFields,
  paymentOutcome,
  planDelete,
  planEdit,
  rejection,
  runEdit,
  sameValue,
  writeOffOutcome,
  type EditStore,
} from "./pos-sync-money";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("payloads", () => {
  it("a customer create carries its own id and the live form rules", () => {
    assert.equal(customerCreatePayload.safeParse({ customer_id: id(1), name: "Amine", phone: "0661000000", credit_limit: 500 }).success, true);
    assert.equal(customerCreatePayload.safeParse({ customer_id: "x", name: "Amine" }).success, false);
    assert.equal(customerCreatePayload.safeParse({ customer_id: id(1), name: "Amine", email: "not-an-email" }).success, false);
    assert.equal(customerCreatePayload.safeParse({ customer_id: id(1), name: "  " }).success, false);
  });
  it("an edit carries what changed and what the till saw", () => {
    const ok = customerUpdatePayload.safeParse({ customer_id: id(1), changes: { name: "Karim B" }, base: { name: "Karim" } });
    assert.equal(ok.success, true);
    assert.equal(customerUpdatePayload.safeParse({ customer_id: id(1), changes: { name: "Karim B" } }).success, false);
    assert.equal(expenseUpdatePayload.safeParse({ expense_id: id(2), changes: { amount: 12.5 }, base: { amount: 10 } }).success, true);
  });
  it("a payment needs a positive amount", () => {
    assert.equal(customerPaymentPayload.safeParse({ payment_id: id(3), customer_id: id(1), amount: 60 }).success, true);
    assert.equal(customerPaymentPayload.safeParse({ payment_id: id(3), customer_id: id(1), amount: 0 }).success, false);
  });
});

describe("who may do what", () => {
  it("follows the gates of the online routes", () => {
    assert.equal(canDo("customer.payment", "cashier"), true);
    assert.equal(canDo("customer.writeoff", "cashier"), false);
    assert.equal(canDo("customer.writeoff", "manager"), true);
    assert.equal(canDo("customer.writeoff", null), true);
    assert.equal(canDo("customer.payment.void", "repair"), true);
    assert.equal(canDo("expense.create", "cashier"), false);
    assert.equal(canDo("expense.delete", "repair"), false);
    assert.equal(canDo("expense.delete", "manager"), true);
    assert.equal(canDo("income.delete", "repair"), true);
    assert.equal(canDo("something.else", null), false);
  });
});

describe("comparing values", () => {
  it("treats the same money, the same instant and blank-as-null as equal", () => {
    assert.equal(sameValue("money", 12.5, "12.50"), true);
    assert.equal(sameValue("money", 12.5, 12.51), false);
    assert.equal(sameValue("date", "2026-12-05T10:00:00+00:00", "2026-12-05T10:00:00.000Z"), true);
    assert.equal(sameValue("text", null, "  "), true);
    assert.equal(sameValue("text", "Karim", "karim"), false);
    assert.equal(sameValue("money", 0, null), false); // limit 0 is not "no limit"
  });
});

describe("planEdit", () => {
  const current = { name: "Karim", phone: "0550123456", email: null, address: null, credit_limit: null };
  it("applies a field nobody changed on the server", () => {
    const p = planEdit(CUSTOMER_FIELDS, current, { name: "Karim" }, { name: "Karim B" });
    assert.deepEqual(p, { patch: { name: "Karim B" }, applied: ["name"], conflicts: [] });
  });
  it("keeps the server value and reports both when the server field changed", () => {
    const p = planEdit(CUSTOMER_FIELDS, { ...current, name: "Karim Benali" }, { name: "Karim" }, { name: "Karim B" });
    assert.deepEqual(p.patch, {});
    assert.deepEqual(p.conflicts, [{ field: "name", mine: "Karim B", theirs: "Karim Benali", base: "Karim" }]);
  });
  it("is quiet when the server already has what the till wants", () => {
    const p = planEdit(CUSTOMER_FIELDS, { ...current, name: "Karim B" }, { name: "Karim" }, { name: "Karim B" });
    assert.deepEqual(p, { patch: {}, applied: ["name"], conflicts: [] });
  });
  it("decides each field on its own", () => {
    const p = planEdit(CUSTOMER_FIELDS, { ...current, phone: "0770000000" }, { name: "Karim", phone: "0550123456" }, { name: "Karim B", phone: "0661111111" });
    assert.deepEqual(p.patch, { name: "Karim B" });
    assert.deepEqual(p.conflicts.map((c) => c.field), ["phone"]);
  });
  it("ignores fields it does not know", () => {
    assert.deepEqual(planEdit(EXPENSE_FIELDS, {}, {}, { balance: 5 }), { patch: {}, applied: [], conflicts: [] });
  });
});

describe("planDelete", () => {
  it("lists the fields that changed on the server since the till saw them", () => {
    const current = { name: "Karim B", phone: "0550123456", email: null, address: null, credit_limit: null };
    assert.deepEqual(planDelete(CUSTOMER_FIELDS, current, { name: "Karim", phone: "0550123456" }), ["name"]);
    assert.deepEqual(planDelete(CUSTOMER_FIELDS, current, { name: "Karim B" }), []);
  });
});

function fakeStore(row: Record<string, unknown> | null, over: Partial<EditStore> = {}) {
  const saved: Record<string, unknown>[] = [];
  const state = { touched: 0 };
  const store: EditStore = {
    load: async () => (row ? { ...row, updated_at: "u" } : null),
    save: async (patch) => {
      saved.push(patch);
      return "ok";
    },
    touch: async () => {
      state.touched++;
    },
    ...over,
  };
  return { store, saved, state };
}

describe("runEdit", () => {
  const row = { name: "Karim", phone: "0550123456", email: null, address: null, credit_limit: null };
  it("saves the fields that are clear", async () => {
    const { store, saved } = fakeStore(row);
    const run = await runEdit(store, CUSTOMER_FIELDS, { name: "Karim B" }, { name: "Karim" });
    assert.equal(run.state, "done");
    assert.deepEqual(saved, [{ name: "Karim B" }]);
  });
  it("touches the row when a clash left nothing to save, so tills re-read it", async () => {
    const { store, saved, state } = fakeStore({ ...row, name: "Other" });
    const run = await runEdit(store, CUSTOMER_FIELDS, { name: "Karim B" }, { name: "Karim" });
    assert.equal(run.state === "done" && run.plan.conflicts.length, 1);
    assert.deepEqual(saved, []);
    assert.equal(state.touched, 1);
  });
  it("sets aside a value the database refuses and saves the rest", async () => {
    let calls = 0;
    const { store, saved } = fakeStore(row, {
      save: async (patch) => {
        calls++;
        if ("email" in patch) return { field: "email", reason: "email_taken" };
        saved.push(patch);
        return "ok";
      },
    });
    const run = await runEdit(store, CUSTOMER_FIELDS, { name: "Karim B", email: "a@b.c" }, { name: "Karim", email: null });
    assert.equal(calls, 2);
    assert.deepEqual(saved, [{ name: "Karim B" }]);
    assert.ok(run.state === "done");
    if (run.state === "done") assert.deepEqual(run.plan.conflicts, [{ field: "email", mine: "a@b.c", theirs: null, base: null, reason: "email_taken" }]);
  });
  it("reports a row that is gone", async () => {
    const { store } = fakeStore(null);
    assert.deepEqual(await runEdit(store, CUSTOMER_FIELDS, { name: "x" }, { name: "y" }), { state: "missing" });
  });
});

describe("normalizeCustomerFields", () => {
  it("applies the live route's rules: blank to null, trimmed, limit rounded", () => {
    assert.deepEqual(normalizeCustomerFields({ name: " Amine ", phone: "  ", email: "a@b.c", address: undefined, credit_limit: 12.346 }), {
      name: "Amine",
      phone: null,
      email: "a@b.c",
      credit_limit: 12.35,
    });
    assert.deepEqual(normalizeCustomerFields({ credit_limit: null }), { credit_limit: null });
  });
});

describe("outcomes", () => {
  const pay = { payment_id: id(3), customer_id: id(1), customer_name: "Karim", balance_before: 40, balance: -60, duplicate: false };
  it("a payment that leaves the customer in credit is recorded and flagged", () => {
    const o = paymentOutcome(pay, 100);
    assert.equal(o.status, "review");
    assert.deepEqual(o.issues!.map((i) => [i.kind, i.severity]), [["balance_negative", "review"]]);
    assert.deepEqual(o.result, { payment_id: id(3), customer_id: id(1), balance: -60 });
  });
  it("a normal payment and a repeated one are quiet", () => {
    assert.equal(paymentOutcome({ ...pay, balance: 10 }, 30).status, "applied");
    assert.equal(paymentOutcome({ ...pay, duplicate: true }, 100).status, "applied");
  });
  it("a write-off that was clamped, or not needed, says so", () => {
    const base = { payment_id: id(4), customer_id: id(1), customer_name: "Karim", requested: 80, applied: 50, balance_before: 50, balance: 0, clamped: true, nothing_to_forgive: false, duplicate: false };
    const clamped = writeOffOutcome(base);
    assert.equal(clamped.status, "review");
    assert.equal(clamped.issues![0].kind, "writeoff_clamped");
    const none = writeOffOutcome({ ...base, payment_id: null, applied: 0, clamped: false, nothing_to_forgive: true });
    assert.deepEqual(none.issues!.map((i) => [i.kind, i.severity]), [["writeoff_not_needed", "info"]]);
    assert.equal(none.status, "applied");
    assert.equal(writeOffOutcome({ ...base, clamped: false, requested: 50 }).status, "applied");
  });
  it("a merged customer is information only", () => {
    const o = customerCreateOutcome({ customer_id: id(1), customer_name: "Karim", client_id: id(9), merged: true });
    assert.equal(o.status, "applied");
    assert.deepEqual(o.issues!.map((i) => [i.kind, i.severity]), [["customer_merged", "info"]]);
    const same = customerCreateOutcome({ customer_id: id(9), customer_name: "Karim senior", created: true, same_phone_as: id(1), same_phone_name: "Karim" });
    assert.deepEqual(same.issues!.map((i) => i.kind), ["customer_same_phone"]);
    assert.deepEqual(customerCreateOutcome({ customer_id: id(9), customer_name: "A", created: true }).issues, []);
  });
  it("an edit with a clash is review, with both values", () => {
    const o = editOutcome("customer", id(1), "Karim", { state: "done", row: { name: "Karim Benali" }, plan: { patch: {}, applied: [], conflicts: [{ field: "name", mine: "Karim B", theirs: "Karim Benali", base: "Karim" }] } });
    assert.equal(o.status, "review");
    assert.deepEqual(o.issues![0], {
      kind: "edit_conflict",
      severity: "review",
      details: { entity: "customer", id: id(1), label: "Karim", fields: [{ field: "name", mine: "Karim B", theirs: "Karim Benali", base: "Karim" }] },
    });
    assert.equal(editOutcome("customer", id(1), "Karim", { state: "missing" }).status, "rejected");
  });
  it("a delete that was skipped is listed, a rejected operation says what was lost", () => {
    const s = deleteSkipped("customer", id(1), "Karim", "has_balance");
    assert.equal(s.status, "review");
    assert.equal(s.issues![0].kind, "delete_skipped");
    const r = rejection("customer.payment", "customer_not_found", "Customer not found.", { amount: 60 });
    assert.equal(r.status, "rejected");
    assert.deepEqual(r.issues![0], { kind: "operation_refused", severity: "rejected", details: { op_kind: "customer.payment", code: "customer_not_found", error: "Customer not found.", amount: 60 } });
  });
});
