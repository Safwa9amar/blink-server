import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lineAmount, planReturn, PosReturnError, returnableAmount, returnableQuantity, type ReturnSale, type ReturnSaleItem } from "./pos-sale-returns";

const item = (id: string, quantity: number, price: number, extra: Partial<ReturnSaleItem> = {}): ReturnSaleItem => ({
  id, title: `Item ${id}`, quantity, price, returned_quantity: 0, is_pack: false, ...extra,
});
const cashSale = (over: Partial<ReturnSale> = {}): ReturnSale => ({ total_amount: 100, discount: 0, amount_paid: 100, payment_type: "cash", has_customer: false, returned_amount: 0, ...over });
const creditSale = (over: Partial<ReturnSale> = {}): ReturnSale => cashSale({ payment_type: "credit", has_customer: true, amount_paid: 20, ...over });
const fails = (fn: () => unknown, code: string) =>
  assert.throws(fn, (e: unknown) => e instanceof PosReturnError && e.code === code);

describe("sale returns: line amount", () => {
  it("is quantity x price rounded to 2 decimals", () => {
    assert.equal(lineAmount(3, 10, 100, 0), 30);
    assert.equal(lineAmount(0.35, 249.99, 100, 0), 87.5);
    assert.equal(lineAmount(1.5, 0.1, 100, 0), 0.15);
  });
  it("shares the whole-sale discount in proportion", () => {
    assert.equal(lineAmount(1, 50, 100, 10), 45);
    assert.equal(lineAmount(2, 25, 200, 50), 37.5);
    assert.equal(lineAmount(1, 33.33, 99.99, 10), 30); // 33.33 x 89.99 / 99.99 = 29.9966.. -> 30.00
  });
  it("does not divide by a zero total or reduce without a discount", () => {
    assert.equal(lineAmount(2, 10, 0, 0), 20);
    assert.equal(lineAmount(2, 10, 0, 5), 20);
    assert.equal(lineAmount(2, 10, 100, 0), 20);
  });
  it("is 0 when the discount equals the total", () => {
    assert.equal(lineAmount(1, 40, 100, 100), 0);
  });
});

describe("sale returns: returnable", () => {
  it("is what was sold minus what was returned, never for packs", () => {
    assert.equal(returnableQuantity(item("a", 3, 10, { returned_quantity: 1 })), 2);
    assert.equal(returnableQuantity(item("a", 2.5, 10, { returned_quantity: 0.1 })), 2.4);
    assert.equal(returnableQuantity(item("a", 3, 10, { is_pack: true })), 0);
  });
  it("money left is final minus earlier returns", () => {
    assert.equal(returnableAmount({ total_amount: 100, discount: 10, returned_amount: 30 }), 60);
    assert.equal(returnableAmount({ total_amount: 100, discount: 10, returned_amount: 95 }), 0);
  });
});

describe("sale returns: cash and card sales", () => {
  it("refunds everything in cash", () => {
    const p = planReturn(cashSale(), [item("a", 5, 10), item("b", 5, 10)], [{ sale_item_id: "a", quantity: 2 }], 0);
    assert.equal(p.amount, 20);
    assert.equal(p.refund_cash, 20);
    assert.equal(p.refund_credit, 0);
    assert.equal(p.balance_after, null);
    assert.equal(p.fully_returned, false);
  });
  it("applies the whole-sale discount", () => {
    const p = planReturn(cashSale({ discount: 20, amount_paid: 80 }), [item("a", 10, 10)], [{ sale_item_id: "a", quantity: 5 }], 0);
    assert.equal(p.amount, 40);
    assert.equal(p.refund_cash, 40);
  });
  it("sums the same line asked twice and orders lines by id", () => {
    const p = planReturn(cashSale(), [item("a", 5, 10), item("b", 5, 10)], [{ sale_item_id: "b", quantity: 1 }, { sale_item_id: "a", quantity: 1 }, { sale_item_id: "b", quantity: 1 }], 0);
    assert.deepEqual(p.lines.map((l) => [l.sale_item_id, l.quantity]), [["a", 1], ["b", 2]]);
    assert.equal(p.amount, 30);
  });
  it("returning everything lands exactly on the final amount", () => {
    const p = planReturn(cashSale({ total_amount: 100, discount: 0 }), [item("a", 3, 33.33), item("b", 1, 0.01)], [{ sale_item_id: "a", quantity: 3 }, { sale_item_id: "b", quantity: 1 }], 0);
    // 99.99 + 0.01 = 100.00
    assert.equal(p.amount, 100);
    assert.equal(p.fully_returned, true);
  });
  it("absorbs rounding drift of earlier returns into the last return", () => {
    // 3 lines of 33.34 under a 0.01 discount: each share rounds, two earlier returns took 0.01 too much / little.
    const sale = cashSale({ total_amount: 100.02, discount: 0.01, amount_paid: 100.01, returned_amount: 66.66 });
    const items = [item("a", 1, 33.34, { returned_quantity: 1 }), item("b", 1, 33.34, { returned_quantity: 1 }), item("c", 1, 33.34)];
    const p = planReturn(sale, items, [{ sale_item_id: "c", quantity: 1 }], 0);
    assert.equal(p.amount, 33.35); // 100.01 - 66.66, not 33.34 x 0.9999
    assert.equal(p.lines[0].amount, 33.35);
  });
  it("never exceeds what is left, even when lines round up", () => {
    const sale = cashSale({ total_amount: 100, discount: 0, returned_amount: 95 });
    const p = planReturn(sale, [item("a", 10, 10, { returned_quantity: 9.5 }), item("z", 1, 0.01)], [{ sale_item_id: "a", quantity: 0.4 }], 0);
    assert.ok(p.amount <= 5);
  });
});

describe("sale returns: credit sales", () => {
  // final 100, deposit 20 -> debt 80
  it("takes the refund off the debt first", () => {
    const p = planReturn(creditSale(), [item("a", 10, 10)], [{ sale_item_id: "a", quantity: 3 }], 80);
    assert.equal(p.amount, 30);
    assert.equal(p.refund_credit, 30);
    assert.equal(p.refund_cash, 0);
    assert.equal(p.balance_after, 50);
  });
  it("hands the rest back in cash once the debt is gone", () => {
    const p = planReturn(creditSale(), [item("a", 10, 10)], [{ sale_item_id: "a", quantity: 10 }], 80);
    assert.equal(p.amount, 100);
    assert.equal(p.refund_credit, 80);
    assert.equal(p.refund_cash, 20); // the deposit
    assert.equal(p.balance_after, 0);
    assert.equal(p.fully_returned, true);
  });
  it("hands back in cash what the customer already repaid (balance smaller than the debt)", () => {
    const p = planReturn(creditSale(), [item("a", 10, 10)], [{ sale_item_id: "a", quantity: 5 }], 10);
    assert.equal(p.amount, 50);
    assert.equal(p.refund_credit, 10);
    assert.equal(p.refund_cash, 40);
    assert.equal(p.balance_after, 0);
  });
  it("never takes the balance below 0 and never touches a zero or negative balance", () => {
    const zero = planReturn(creditSale(), [item("a", 10, 10)], [{ sale_item_id: "a", quantity: 2 }], 0);
    assert.equal(zero.refund_credit, 0);
    assert.equal(zero.refund_cash, 20);
    assert.equal(zero.balance_after, 0);
    const negative = planReturn(creditSale(), [item("a", 10, 10)], [{ sale_item_id: "a", quantity: 2 }], -15);
    assert.equal(negative.refund_credit, 0);
    assert.equal(negative.refund_cash, 20);
    assert.equal(negative.balance_after, -15);
  });
  it("counts earlier returns against the debt (second return, debt partly gone)", () => {
    // first return of 30 took 30 off the debt (balance 80 -> 50); now 60 more: only 50 of debt remain on this sale
    const sale = creditSale({ returned_amount: 30 });
    const p = planReturn(sale, [item("a", 10, 10, { returned_quantity: 3 })], [{ sale_item_id: "a", quantity: 6 }], 50);
    assert.equal(p.amount, 60);
    assert.equal(p.refund_credit, 50);
    assert.equal(p.refund_cash, 10);
  });
  it("a customer's other debts are not touched beyond this sale's own debt", () => {
    // balance 500 (other sales), this sale owes 80: only 80 can come off
    const p = planReturn(creditSale(), [item("a", 10, 10)], [{ sale_item_id: "a", quantity: 10 }], 500);
    assert.equal(p.refund_credit, 80);
    assert.equal(p.refund_cash, 20);
    assert.equal(p.balance_after, 420);
  });
  it("a credit sale without a customer is all cash", () => {
    const p = planReturn(creditSale({ has_customer: false }), [item("a", 10, 10)], [{ sale_item_id: "a", quantity: 2 }], 0);
    assert.equal(p.refund_cash, 20);
    assert.equal(p.balance_after, null);
  });
  it("the refund total always equals credit + cash", () => {
    for (const balance of [0, 5, 25, 80, 1000]) {
      const p = planReturn(creditSale({ discount: 7, amount_paid: 13 }), [item("a", 9, 11.11)], [{ sale_item_id: "a", quantity: 4 }], balance);
      assert.equal(Math.round((p.refund_cash + p.refund_credit) * 100), Math.round(p.amount * 100));
    }
  });
});

describe("sale returns: refusals", () => {
  const sale = cashSale();
  const items = [item("a", 2, 10), item("p", 1, 50, { is_pack: true }), item("r", 4, 5, { returned_quantity: 4 })];
  it("rejects an empty or non-positive request", () => {
    fails(() => planReturn(sale, items, [], 0), "invalid_line");
    fails(() => planReturn(sale, items, [{ sale_item_id: "a", quantity: 0 }], 0), "invalid_line");
    fails(() => planReturn(sale, items, [{ sale_item_id: "a", quantity: -1 }], 0), "invalid_line");
    fails(() => planReturn(sale, items, [{ sale_item_id: "a", quantity: 0.0004 }], 0), "invalid_line");
  });
  it("rejects a line that is not in the sale", () => {
    fails(() => planReturn(sale, items, [{ sale_item_id: "zzz", quantity: 1 }], 0), "invalid_line");
  });
  it("rejects a pack line", () => {
    fails(() => planReturn(sale, items, [{ sale_item_id: "p", quantity: 1 }], 0), "pack_line");
  });
  it("rejects more than is left, including a second return of the same lines", () => {
    fails(() => planReturn(sale, items, [{ sale_item_id: "a", quantity: 3 }], 0), "over_return");
    fails(() => planReturn(sale, items, [{ sale_item_id: "r", quantity: 1 }], 0), "over_return");
    fails(() => planReturn(sale, items, [{ sale_item_id: "a", quantity: 1.5 }, { sale_item_id: "a", quantity: 1 }], 0), "over_return");
  });
  it("accepts weighed quantities with 3 decimals", () => {
    const p = planReturn(cashSale({ total_amount: 25, amount_paid: 25 }), [item("w", 2.5, 10)], [{ sale_item_id: "w", quantity: 1.234 }], 0);
    assert.equal(p.amount, 12.34);
  });
});
