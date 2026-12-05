import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cancelOutcome, saleCancelPayload, saleCreatePayload, saleOutcome, type OfflineSaleResult } from "./pos-sync-sales";

const base: OfflineSaleResult = {
  sale_id: "f0000000-0000-4000-8000-000000000001",
  receipt_no: "2-000481",
  duplicate: false,
  total_amount: 220,
  discount: 0,
  final_amount: 220,
  amount_paid: 220,
  debt: 0,
  stock_before: [],
  warnings: [],
  price_diffs: [],
  missing_products: [],
  over_limit: false,
  balance_after: null,
  credit_limit: null,
  customer_missing: false,
  renumbered: false,
};
const at = { occurredAt: "2026-12-06T10:00:00.000Z", serverNow: new Date("2026-12-06T11:00:00.000Z"), blockHours: 72 };

describe("pos-sync-sales", () => {
  it("accepts a product line and a pack line, refuses a line that is both or neither", () => {
    const ok = saleCreatePayload.safeParse({
      sale_id: base.sale_id,
      receipt_no: "2-000481",
      payment_type: "cash",
      items: [
        { product_id: "c0000000-0000-4000-8000-000000000001", quantity: 0.35, price: 249.99, title: "Rice" },
        { pack_id: "90000000-0000-4000-8000-000000000001", quantity: 2, price: 300, name: "Breakfast", items: [{ product_id: "c0000000-0000-4000-8000-000000000001", name: "Milk", quantity: 1, free_qty: 1 }] },
      ],
    });
    assert.equal(ok.success, true);
    const bad = saleCreatePayload.safeParse({ sale_id: base.sale_id, receipt_no: "2-000481", payment_type: "cash", items: [{ quantity: 1, price: 1, title: "x" }] });
    assert.equal(bad.success, false);
    assert.equal(saleCreatePayload.safeParse({ sale_id: base.sale_id, receipt_no: "481", payment_type: "cash", items: [] }).success, false);
  });

  it("a clean sale is applied with no review item", () => {
    const o = saleOutcome(base, at);
    assert.equal(o.status, "applied");
    assert.deepEqual(o.issues, []);
    assert.deepEqual(o.result, { sale_id: base.sale_id, receipt_no: "2-000481" });
  });

  it("an answer for a sale already recorded is applied quietly", () => {
    assert.equal(saleOutcome({ ...base, duplicate: true }, at).status, "applied");
  });

  it("flags a price that differs, a deleted product, a passed credit limit and a missing customer", () => {
    const o = saleOutcome(
      {
        ...base,
        price_diffs: [{ product_id: "p", title: "Milk", charged: 100, catalog: 110, quantity: 1 }],
        missing_products: [{ title: "Old sweet", quantity: 1, price: 50 }],
        over_limit: true,
        balance_after: 400,
        credit_limit: 300,
      },
      at
    );
    assert.equal(o.status, "review");
    assert.deepEqual(o.issues!.map((i) => i.kind), ["price_differs", "product_deleted", "credit_limit_passed"]);
    assert.ok(o.issues!.every((i) => i.severity === "review" && i.details.receipt_no === "2-000481"));
    const m = saleOutcome({ ...base, customer_missing: true, debt: 110 }, at);
    assert.deepEqual(m.issues!.map((i) => [i.kind, i.details.debt]), [["customer_missing", 110]]);
  });

  it("a renumbered receipt is information only", () => {
    const o = saleOutcome({ ...base, renumbered: true, receipt_no: "1-000001-F000" }, at);
    assert.equal(o.status, "applied");
    assert.deepEqual(o.issues!.map((i) => [i.kind, i.severity]), [["receipt_renumbered", "info"]]);
  });

  it("flags a sale that waited longer than the offline limit", () => {
    const o = saleOutcome(base, { ...at, occurredAt: "2026-12-01T10:00:00.000Z" });
    assert.equal(o.status, "review");
    assert.equal(o.issues![0].kind, "late_offline");
  });
});

describe("sale.cancel", () => {
  it("accepts a reason from the list and an optional note", () => {
    assert.equal(saleCancelPayload.safeParse({ sale_id: base.sale_id, reason: "mistake", actor_name: "Amine" }).success, true);
    assert.equal(saleCancelPayload.safeParse({ sale_id: base.sale_id, reason: "bored", actor_name: "Amine" }).success, false);
  });
  it("a cancel already done is fine; a sale the server never got is refused for good", () => {
    assert.deepEqual(cancelOutcome({ code: "already_cancelled", message: "x" }), { status: "applied", result: { already_cancelled: true } });
    assert.equal(cancelOutcome({ code: "not_found", message: "Sale not found." }).status, "rejected");
    assert.equal(cancelOutcome({ code: "invalid_reason", message: "x" }).code, "invalid_reason");
  });
});
