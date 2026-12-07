import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { posCashCloseBody, posCashMovementBody, posCashOpenBody } from "../validators/pos-cash";
import { difference, isMissingTable, isUniqueViolation, movementTotals, normalizeSummary, toMovement, toSession } from "./pos-cash";

const U = "a0000000-0000-4000-8000-000000000001";
const good = {
  opening_float: 5000, cash_sales: 12000.555, cash_sales_count: 4, credit_deposits: 0, debt_payments: 300, cash_in: 100, cash_out: 250,
  refunds_cash: 0, card_sales: 0, credit_sales: 800, sales_count: 6, expected_cash: 17150.55,
};

describe("pos cash summary", () => {
  it("rounds money to 2 decimals and keeps only known fields", () => {
    const s = normalizeSummary({ ...good, extra: 9 })!;
    assert.equal(s.cash_sales, 12000.56);
    assert.equal("extra" in s, false);
    assert.equal(s.sales_count, 6);
  });
  it("expected_cash may be negative, nothing else may", () => {
    assert.equal(normalizeSummary({ ...good, expected_cash: -40 })!.expected_cash, -40);
    assert.equal(normalizeSummary({ ...good, cash_out: -1 }), null);
    assert.equal(normalizeSummary({ ...good, opening_float: -1 }), null);
  });
  it("refuses missing, non-numeric, non-finite and fractional-count fields", () => {
    const { cash_in: _x, ...missing } = good;
    for (const bad of [missing, { ...good, cash_in: "1" }, { ...good, cash_in: NaN }, { ...good, cash_in: Infinity }, { ...good, sales_count: 1.5 }, { ...good, sales_count: -1 }, null, [], "x"]) {
      assert.equal(normalizeSummary(bad), null, JSON.stringify(bad));
    }
  });
});

describe("pos cash difference", () => {
  it("is counted minus expected, 2 decimals", () => {
    assert.equal(difference(100, 100), 0);
    assert.equal(difference(110.1, 100), 10.1);
    assert.equal(difference(90, 100.25), -10.25);
    assert.equal(difference(0.3, 0.1), 0.2);
  });
});

describe("pos cash mappers and helpers", () => {
  it("maps rows to the API shape with numbers and nulls", () => {
    const s = toSession({
      id: U, device_id: null, opened_at: "t", opened_by_staff_id: null, opened_by_name: "Owner", opening_float: "10.50", open_note: null,
      closed_at: null, closed_by_staff_id: null, closed_by_name: null, counted_cash: null, expected_cash: null, difference: null, summary: null, close_note: null,
    });
    assert.equal(s.opening_float, 10.5);
    assert.equal(s.counted_cash, null);
    assert.equal(s.summary, null);
    const m = toMovement({ id: U, session_id: U, kind: "in", amount: "5.00", reason: "change", note: null, staff_id: null, staff_name: null, created_at: "t" });
    assert.equal(m.amount, 5);
  });
  it("totals cash in and out", () => {
    assert.deepEqual(movementTotals([{ kind: "in", amount: "10.10" }, { kind: "in", amount: 0.2 }, { kind: "out", amount: 3 }]), { cash_in: 10.3, cash_out: 3 });
    assert.deepEqual(movementTotals([]), { cash_in: 0, cash_out: 0 });
  });
  it("recognises a missing table and a unique violation", () => {
    assert.ok(isMissingTable({ code: "42P01", message: "x" }));
    assert.ok(isMissingTable({ message: 'relation "public.pos_cash_sessions" does not exist' }));
    assert.ok(isMissingTable({ code: "PGRST205", message: "Could not find the table" }));
    assert.ok(!isMissingTable({ code: "23505", message: "duplicate key" }));
    assert.ok(!isMissingTable(null));
    assert.ok(isUniqueViolation({ code: "23505", message: 'duplicate key value violates unique constraint "uq_pos_cash_sessions_one_open"' }, "uq_pos_cash_sessions_one_open"));
    assert.ok(!isUniqueViolation({ code: "23505", message: 'duplicate key ... "pos_cash_sessions_pkey"' }, "uq_pos_cash_sessions_one_open"));
    assert.ok(!isUniqueViolation({ code: "42P01", message: "x" }));
  });
});

describe("pos cash request bodies", () => {
  const at = "2026-12-13T08:00:00.000Z";
  it("open", () => {
    assert.ok(posCashOpenBody.safeParse({ id: U, opened_at: at, opening_float: 0 }).success);
    assert.ok(posCashOpenBody.safeParse({ id: U, device_id: null, opened_at: at, opening_float: 10, note: "x" }).success);
    for (const bad of [{ id: "x", opened_at: at, opening_float: 0 }, { id: U, opened_at: "nope", opening_float: 0 }, { id: U, opened_at: at, opening_float: -1 }, { id: U, opened_at: at }]) {
      assert.ok(!posCashOpenBody.safeParse(bad).success, JSON.stringify(bad));
    }
  });
  it("close", () => {
    assert.ok(posCashCloseBody.safeParse({ closed_at: at, counted_cash: 10, expected_cash: -3, summary: good }).success);
    assert.ok(!posCashCloseBody.safeParse({ closed_at: at, counted_cash: -1, expected_cash: 0, summary: good }).success);
    assert.ok(!posCashCloseBody.safeParse({ closed_at: at, counted_cash: 1, expected_cash: 0 }).success);
  });
  it("movement", () => {
    const m = { id: U, session_id: U, kind: "out", amount: 5, reason: "supplier", created_at: at };
    assert.ok(posCashMovementBody.safeParse(m).success);
    for (const bad of [{ ...m, amount: 0 }, { ...m, kind: "x" }, { ...m, reason: "gift" }, { ...m, session_id: "x" }]) {
      assert.ok(!posCashMovementBody.safeParse(bad).success, JSON.stringify(bad));
    }
  });
});
