import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ageCustomerDebt,
  blankToNull,
  bucketForAge,
  buildStatement,
  isOverdue,
  pickBlinkUser,
  repairCreditAsCharge,
} from "./pos-customers";

const NOW = new Date("2026-06-30T12:00:00Z");
const sale = (id: string, date: string, total: number, paid = 0, due: string | null = null) => ({
  id,
  saleDate: date,
  dueDate: due,
  totalAmount: total,
  discount: 0,
  amountPaid: paid,
});

describe("bucketForAge / isOverdue", () => {
  it("buckets by age", () => {
    assert.equal(bucketForAge(30), "current");
    assert.equal(bucketForAge(31), "days31to60");
    assert.equal(bucketForAge(61), "days61to90");
    assert.equal(bucketForAge(91), "over90");
  });
  it("is overdue only after the due day has fully passed", () => {
    const due = new Date("2026-06-29T00:00:00Z");
    assert.equal(isOverdue(due, new Date("2026-06-29T23:59:00Z")), false);
    assert.equal(isOverdue(due, new Date("2026-06-30T00:00:00Z")), true);
  });
});

describe("ageCustomerDebt", () => {
  it("allocates the balance to the most recent credit sales (FIFO payments)", () => {
    const r = ageCustomerDebt(150, [sale("a", "2026-03-01T00:00:00Z", 100), sale("b", "2026-06-20T00:00:00Z", 100)], "2026-01-01", NOW);
    assert.equal(r.outstanding, 150);
    assert.deepEqual(r.entries.map((e) => [e.saleId, e.amount]), [["a", 50], ["b", 100]]);
    assert.equal(r.buckets.over90, 50);
    assert.equal(r.buckets.current, 100);
    assert.equal(r.overdueAmount, 50);
    assert.equal(r.oldestAgeDays, 121);
  });
  it("reports unexplained balance as an opening entry", () => {
    const r = ageCustomerDebt(80, [sale("a", "2026-06-20T00:00:00Z", 30)], "2026-01-01T00:00:00Z", NOW);
    assert.equal(r.entries[0].saleId, null);
    assert.equal(r.entries[0].amount, 50);
  });
  it("ignores fully paid sales and a customer in credit", () => {
    assert.equal(ageCustomerDebt(-5, [sale("a", "2026-06-01", 10)], "2026-01-01", NOW).entries.length, 0);
    assert.equal(ageCustomerDebt(10, [sale("a", "2026-06-01T00:00:00Z", 10, 10)], "2026-06-01T00:00:00Z", NOW).entries[0].saleId, null);
  });
  it("uses an explicit due date", () => {
    const r = ageCustomerDebt(10, [sale("a", "2026-06-01T00:00:00Z", 10, 0, "2026-06-10T00:00:00Z")], "2026-01-01", NOW);
    assert.equal(r.entries[0].hasExplicitDueDate, true);
    assert.equal(r.overdueAmount, 10);
  });
});

describe("repairCreditAsCharge", () => {
  it("only repairs with credit left", () => {
    const base = { id: "r", collectedAt: null, dueDate: null, updatedAt: "2026-06-01" };
    assert.equal(repairCreditAsCharge({ ...base, creditAmount: 0 }), null);
    assert.equal(repairCreditAsCharge({ ...base, creditAmount: 40 })?.totalAmount, 40);
  });
});

describe("input helpers", () => {
  it("blankToNull", () => {
    assert.equal(blankToNull("  "), null);
    assert.equal(blankToNull(undefined), null);
    assert.equal(blankToNull(" a@b.c "), "a@b.c");
  });
  it("pickBlinkUser links only an unambiguous match", () => {
    assert.equal(pickBlinkUser([]), null);
    assert.equal(pickBlinkUser([{ id: "1" }, { id: "2" }]), null);
    assert.equal(pickBlinkUser([{ id: "1" }]), "1");
  });
});

describe("buildStatement", () => {
  const entries = [
    { id: "1", kind: "sale" as const, date: "2026-05-01T00:00:00Z", amount: 100, ref: "A1" },
    { id: "2", kind: "payment" as const, date: "2026-05-10T00:00:00Z", amount: -30, ref: null },
    { id: "3", kind: "sale" as const, date: "2026-06-01T00:00:00Z", amount: 50, ref: "B2" },
  ];
  it("reconciles with the stored balance, folding unexplained debt into the opening", () => {
    const s = buildStatement(entries, 140);
    assert.equal(s.opening_balance, 20);
    assert.equal(s.closing_balance, 140);
    assert.equal(s.total_charges, 150);
    assert.equal(s.total_credits, 30);
  });
  it("honours a date range", () => {
    const s = buildStatement(entries, 120, "2026-05-05T00:00:00Z", "2026-05-31T00:00:00Z");
    assert.equal(s.opening_balance, 100);
    assert.equal(s.lines.length, 1);
    assert.equal(s.closing_balance, 70);
  });
});
