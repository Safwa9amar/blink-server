import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MONEY_HANDLERS, failed } from "./pos-sync-money-handlers";
import { canDo } from "./pos-sync-money";

const KINDS = [
  "customer.create", "customer.update", "customer.delete", "customer.payment", "customer.writeoff", "customer.payment.void", "customer.remind",
  "expense.create", "expense.update", "expense.delete", "income.create", "income.update", "income.delete",
  "finance_category.create", "finance_category.update", "finance_category.delete",
];
const ctx = (staffRole: "manager" | "cashier" | "repair" | null) => ({
  storeId: "s", deviceId: "d", staffId: staffRole ? "staff" : null, staffRole, actorUserId: "u", opId: "o", occurredAt: "2026-12-06T10:00:00.000Z",
});

describe("money handlers", () => {
  it("registers every operation, and every one has a role gate", () => {
    assert.deepEqual(Object.keys(MONEY_HANDLERS).sort(), [...KINDS].sort());
    for (const k of KINDS) assert.equal(canDo(k, null), true, `${k} must be allowed for the owner`);
  });
  it("refuses a role that may not do it before touching anything, and tells the review list", async () => {
    const out = await MONEY_HANDLERS["expense.create"](ctx("cashier"), {});
    assert.equal(out.status, "rejected");
    assert.equal(out.code, "pos_role_denied");
    assert.equal(out.issues?.[0].kind, "operation_refused");
    assert.equal((await MONEY_HANDLERS["customer.writeoff"](ctx("cashier"), {})).code, "pos_role_denied");
    assert.equal((await MONEY_HANDLERS["expense.delete"](ctx("repair"), {})).code, "pos_role_denied");
  });
  it("refuses a malformed payload", async () => {
    const out = await MONEY_HANDLERS["customer.payment"](ctx("cashier"), { amount: -1 });
    assert.equal(out.status, "rejected");
    assert.equal(out.code, "invalid_payload");
  });
});

describe("rpc refusals", () => {
  it("a SQL function's own error is final, a data exception is unrecordable, anything else retries", () => {
    const known = failed("customer.payment", { code: "P0001", message: "customer_not_found" }, { amount: 5 });
    assert.equal(known.status, "rejected");
    assert.equal(known.code, "customer_not_found");
    assert.deepEqual(known.issues?.[0].details, {
      op_kind: "customer.payment",
      code: "customer_not_found",
      error: "Customer not found or access denied.",
      amount: 5,
    });
    assert.equal(failed("customer.payment", { code: "22003", message: "numeric field overflow" }).code, "unrecordable");
    assert.throws(() => failed("customer.payment", { code: "08006", message: "connection lost" }), /connection lost/);
    assert.throws(() => failed("customer.payment", null), /rpc returned nothing/);
  });
});
