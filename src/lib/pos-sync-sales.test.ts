import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cancelOutcome, rpcErrorOutcome, saleCancelPayload, manualLinePrices, saleCreatePayload, saleOutcome, type OfflineSaleResult } from "./pos-sync-sales";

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

  it("an answer for a sale already recorded is applied quietly when it carries no flags", () => {
    const o = saleOutcome({ sale_id: base.sale_id, receipt_no: base.receipt_no, duplicate: true }, at);
    assert.equal(o.status, "applied");
    assert.deepEqual(o.issues, []);
  });

  it("a duplicate answer builds the same issues from the flags stored with the sale", () => {
    const flags = { price_diffs: [{ product_id: "p", title: "Milk", charged: 95, catalog: 110, quantity: 1 }], final_amount: 95 };
    const first = saleOutcome({ ...base, ...flags }, at);
    const again = saleOutcome({ sale_id: base.sale_id, receipt_no: base.receipt_no, duplicate: true, ...flags }, at);
    assert.deepEqual(again, first);
    assert.equal(again.status, "review");
    const late = saleOutcome({ sale_id: base.sale_id, receipt_no: base.receipt_no, duplicate: true }, { ...at, occurredAt: "2026-12-01T10:00:00.000Z" });
    assert.equal(late.issues![0].kind, "late_offline");
  });

  it("bounds the payload so one bad record cannot poison the queue", () => {
    const sale = (line: object, extra: object = {}) => ({ sale_id: base.sale_id, receipt_no: "2-000481", payment_type: "cash", items: [{ product_id: "c0000000-0000-4000-8000-000000000001", quantity: 1, price: 1, title: "x", ...line }], ...extra });
    const ok = (v: unknown) => saleCreatePayload.safeParse(v).success;
    assert.equal(ok(sale({})), true);
    assert.equal(ok(sale({ quantity: 0.0001 })), false);
    assert.equal(ok(sale({ quantity: 0.001 })), true);
    assert.equal(ok(sale({ quantity: 1_000_000 })), false);
    assert.equal(ok(sale({ price: 100_000_000 })), false);
    assert.equal(ok(sale({ price: 99_999_999 })), true);
    assert.equal(ok(sale({}, { discount: 1_000_000_000 })), false);
    assert.equal(ok(sale({}, { amount_paid: 1_000_000_000 })), false);
    // 99,999,999 x 999,999 is far above the 9,999,999,999 total cap
    assert.equal(ok(sale({ price: 99_999_999, quantity: 999_999 })), false);
    const pack = (n: number) => ({ pack_id: "90000000-0000-4000-8000-000000000001", quantity: 1, price: 1, name: "B", items: [{ product_id: "c0000000-0000-4000-8000-000000000001", name: "M", quantity: n, free_qty: 0 }] });
    assert.equal(ok({ ...sale({}), items: [pack(9999)] }), true);
    assert.equal(ok({ ...sale({}), items: [pack(10000)] }), false);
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
    const o = saleOutcome({ ...base, renumbered: true, receipt_no: "1-000001-F0000000" }, at);
    assert.equal(o.status, "applied");
    assert.deepEqual(o.issues!.map((i) => [i.kind, i.severity]), [["receipt_renumbered", "info"]]);
  });

  it("flags a sale that waited longer than the offline limit", () => {
    const o = saleOutcome(base, { ...at, occurredAt: "2026-12-01T10:00:00.000Z" });
    assert.equal(o.status, "review");
    assert.equal(o.issues![0].kind, "late_offline");
  });
});

describe("sale.create manual price lines", () => {
  const P1 = "a0000000-0000-4000-8000-000000000001";
  const P2 = "a0000000-0000-4000-8000-000000000002";
  const diff = (id: string, charged = 90) => ({ product_id: id, title: "x", charged, catalog: 100, quantity: 1 });
  const mp = (...lines: object[]) => manualLinePrices(lines);
  const pay = (line: Record<string, unknown>) => ({
    sale_id: base.sale_id, receipt_no: "2-000481", payment_type: "cash",
    items: [{ product_id: P1, quantity: 1, price: 90, title: "x", ...line }],
  });
  it("accepts manual and list_price, refuses a bad manual value or other extra keys", () => {
    assert.ok(saleCreatePayload.safeParse(pay({ manual: "discount", list_price: 100 })).success);
    assert.ok(saleCreatePayload.safeParse(pay({ manual: "override" })).success);
    assert.ok(saleCreatePayload.safeParse(pay({})).success);
    assert.ok(!saleCreatePayload.safeParse(pay({ manual: "gift" })).success);
    assert.ok(!saleCreatePayload.safeParse(pay({ list_price: -1 })).success);
    assert.ok(!saleCreatePayload.safeParse(pay({ other: 1 })).success);
  });
  it("a manual line raises no price_differs; the other differing line still does", () => {
    const r = { ...base, price_diffs: [diff(P1), diff(P2)] };
    const o = saleOutcome(r, { ...at, manualPrices: mp({ product_id: P1, price: 90, manual: "discount" }) });
    assert.equal(o.issues!.length, 1);
    assert.deepEqual((o.issues![0].details.lines as { product_id: string }[]).map((l) => l.product_id), [P2]);
    const none = saleOutcome({ ...base, price_diffs: [diff(P1)] }, { ...at, manualPrices: mp({ product_id: P1, price: 90, manual: "discount" }) });
    assert.equal(none.status, "applied");
    assert.deepEqual(none.issues, []);
  });
  it("a replay with the same payload gives the same issues", () => {
    const flags = { final_amount: 220, price_diffs: [diff(P1), diff(P2)] };
    const ctx = { ...at, manualPrices: mp({ product_id: P1, price: 90, manual: "discount" }) };
    const first = saleOutcome({ ...base, ...flags }, ctx);
    const again = saleOutcome({ sale_id: base.sale_id, receipt_no: base.receipt_no, duplicate: true, ...flags }, ctx);
    assert.deepEqual(again.issues, first.issues);
  });
  it("manualLinePrices counts the manual lines per product and price (cents)", () => {
    const m = manualLinePrices([
      { product_id: P1, price: 90, manual: "discount" }, { product_id: P1, price: 100 },
      { product_id: P2, price: 8.5, manual: "override" }, { product_id: P2, price: 8.5, manual: "discount" },
      { pack_id: "z", items: [], price: 5 },
    ]);
    assert.deepEqual([...m.entries()], [[`${P1}|9000`, 1], [`${P2}|850`, 2]]);
  });
  it("a carton line (manual override, lower unit price) next to a loose line: only the plain line is reported", () => {
    // Catalog 100; loose unit sold at 100 (no diff), carton unit sold at 80 (manual) -> diff hidden.
    const carton = mp({ product_id: P1, price: 80, manual: "override" }, { product_id: P1, price: 100 });
    const hidden = saleOutcome({ ...base, price_diffs: [diff(P1, 80)] }, { ...at, manualPrices: carton });
    assert.deepEqual(hidden.issues, []);
    // The loose line was also changed by hand on the till without `manual`: still reported.
    const both = saleOutcome({ ...base, price_diffs: [diff(P1, 80), diff(P1, 95)] }, { ...at, manualPrices: carton });
    assert.deepEqual((both.issues![0].details.lines as { charged: number }[]).map((l) => l.charged), [95]);
    // A manual line at another price does not hide this diff.
    const other = saleOutcome({ ...base, price_diffs: [diff(P1, 70)] }, { ...at, manualPrices: carton });
    assert.equal(other.issues!.length, 1);
    // Two plain lines at the manual price: only as many diffs are hidden as there are manual lines.
    const dup = saleOutcome({ ...base, price_diffs: [diff(P1, 80), diff(P1, 80)] }, { ...at, manualPrices: carton });
    assert.equal((dup.issues![0].details.lines as unknown[]).length, 1);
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

describe("rpcErrorOutcome", () => {
  const known = (k: { code: string; message: string }) => cancelOutcome(k);
  it("hands a POS| error to the caller's rule", () => {
    assert.equal(rpcErrorOutcome({ message: "POS|not_found|Sale not found." }, { code: "not_found", message: "Sale not found." }, known).code, "not_found");
  });
  it("refuses for good a data exception (SQLSTATE 22xxx): it will never succeed", () => {
    const o = rpcErrorOutcome({ code: "22003", message: "numeric field overflow" }, null, known);
    assert.equal(o.status, "rejected");
    assert.equal(o.code, "unrecordable");
    assert.equal(o.error, "numeric field overflow");
  });
  it("keeps the message short", () => {
    assert.ok(rpcErrorOutcome({ code: "22P02", message: "x".repeat(500) }, null, known).error!.length <= 200);
  });
  it("throws (retry) for a race on the sale id and for anything else", () => {
    assert.throws(() => rpcErrorOutcome({ code: "23505", message: 'duplicate key value violates unique constraint "pos_sales_pkey"' }, null, known));
    assert.throws(() => rpcErrorOutcome({ code: "57014", message: "canceling statement" }, null, known));
    assert.throws(() => rpcErrorOutcome({ message: "fetch failed" }, null, known));
    assert.throws(() => rpcErrorOutcome(null, null, known), /returned nothing/);
  });
});
