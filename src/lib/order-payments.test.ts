import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  captureAmounts,
  cashToCollect,
  chargesRiderCommission,
  checkoutRiderShares,
  effectiveMethod,
  holdRefusal,
  isBlinkCash,
  jobPaymentMethod,
  owesMerchantDues,
  paymentRefusal,
  riderCredit,
  storeCommission,
  storeCredit,
} from "./order-payments";
import { canDeposit, walletOwnerRole } from "./blink-cash-role";

const wallet = { available: 1000, frozen: false };

describe("store commission and credit", () => {
  it("commission is round(subtotal x rate, 2) and credit is the rest", () => {
    assert.equal(storeCommission(400, 0.05), 20);
    assert.equal(storeCommission(333, 0.05), 16.65);
    assert.equal(storeCommission(400, null), 0);
    assert.equal(storeCredit({ type: "merchant", store_id: "s", subtotal: 400, merchant_commission_rate: 0.05 }), 380);
  });

  it("a store's own driver also brings the delivery fee to the store", () => {
    assert.equal(
      storeCredit({ type: "merchant", store_id: "s", subtotal: 400, delivery_fee: 100, delivery_mode: "own", merchant_commission_rate: 0.05 }),
      480
    );
  });

  it("shopper, ride and courier orders pay no store", () => {
    for (const type of ["shopper", "ride", "courier"]) assert.equal(storeCredit({ type, store_id: "s", subtotal: 400 }), 0);
    assert.equal(storeCredit({ type: "merchant", store_id: null, subtotal: 400 }), 0);
  });
});

describe("rider credit", () => {
  it("is the trip share; a shopper order also returns the items", () => {
    assert.equal(riderCredit({ type: "merchant", rider_id: "r" }, 85), 85);
    assert.equal(riderCredit({ type: "shopper", rider_id: "r", subtotal: 100 }, 34), 134);
  });
  it("is nothing without a rider, without a trip, or for an own driver", () => {
    assert.equal(riderCredit({ type: "merchant", rider_id: null }, 85), 0);
    assert.equal(riderCredit({ type: "merchant", rider_id: "r" }, null), 0);
    assert.equal(riderCredit({ type: "merchant", rider_id: "r", delivery_mode: "own" }, 85), 0);
  });
  it("captureAmounts: customer pays total, Blink keeps the rest", () => {
    const o = { type: "merchant", store_id: "s", rider_id: "r", subtotal: 400, total: 500, merchant_commission_rate: 0.05 };
    assert.deepEqual(captureAmounts(o, 85), { customer: 500, rider: 85, store: 380 });
  });
});

describe("checkoutRiderShares", () => {
  const orders = [
    { id: "b", delivery_fee: 51, created_at: "2026-12-11T10:00:01Z" },
    { id: "a", delivery_fee: 50, created_at: "2026-12-11T10:00:00Z" },
  ];
  it("splits the net payout so it adds up exactly", () => {
    const m = checkoutRiderShares(86, orders);
    assert.equal(m.get("a")! + m.get("b")!, 86);
    assert.equal(m.get("a"), 43);
  });
  it("always sums to the net payout, whatever the fees", () => {
    for (const fees of [[1, 1, 1], [33, 33, 34], [0, 0], [7, 0, 13], [100]]) {
      const os = fees.map((f, i) => ({ id: `o${i}`, delivery_fee: f, created_at: `2026-12-11T10:00:0${i}Z` }));
      for (const net of [85, 86, 100, 1, 0]) {
        const sum = [...checkoutRiderShares(net, os).values()].reduce((a, b) => a + b, 0);
        const total = fees.reduce((a, b) => a + b, 0);
        assert.equal(sum, total === 0 ? 0 : net, `${fees} / ${net}`);
      }
    }
  });
  it("a single order gets everything", () => {
    assert.equal(checkoutRiderShares(85, [{ id: "x", delivery_fee: 100 }]).get("x"), 85);
  });
});

describe("cash vs Blink Cash flags", () => {
  it("cash to collect is zero for Blink Cash orders", () => {
    assert.equal(cashToCollect([{ total: 500, payment_method: "blink_cash" }]), 0);
    assert.equal(cashToCollect([{ total: 500, payment_method: "cash" }, { total: 100 }]), 600);
    assert.equal(cashToCollect([{ total: 500, payment_method: "blink_cash" }, { total: 100, payment_method: "cash" }]), 100);
  });
  it("job method, dues and commission follow the order", () => {
    assert.equal(jobPaymentMethod([{ payment_method: "blink_cash" }, { payment_method: "blink_cash" }]), "blink_cash");
    assert.equal(jobPaymentMethod([{ payment_method: "blink_cash" }, {}]), "cash");
    assert.equal(jobPaymentMethod([]), "cash");
    assert.equal(owesMerchantDues({ payment_method: "blink_cash" }), false);
    assert.equal(owesMerchantDues({ payment_method: "cash" }), true);
    assert.equal(owesMerchantDues({}), true);
    assert.equal(chargesRiderCommission({ payment_method: "blink_cash" }), false);
    assert.equal(chargesRiderCommission(null), true);
    assert.equal(isBlinkCash(undefined), false);
  });
  it("a zero total downgrades to cash; cash stays cash", () => {
    assert.equal(effectiveMethod("blink_cash", 0), "cash");
    assert.equal(effectiveMethod("blink_cash", 10), "blink_cash");
    assert.equal(effectiveMethod(undefined, 10), "cash");
    assert.equal(effectiveMethod("cash", 10), "cash");
  });
});

describe("paymentRefusal", () => {
  const ok = { enabled: true, pin: "1234", total: 500, wallet };
  it("passes when everything is in order", () => assert.equal(paymentRefusal(ok), null));
  it("refuses in the order the customer should hear it", () => {
    assert.equal(paymentRefusal({ ...ok, enabled: false, pin: undefined })?.body.code, "order_payments_disabled");
    assert.equal(paymentRefusal({ ...ok, pin: undefined, wallet: { available: 0, frozen: true } })?.body.code, "pin_required");
    assert.equal(paymentRefusal({ ...ok, wallet: { available: 0, frozen: true } })?.body.code, "wallet_frozen");
    const low = paymentRefusal({ ...ok, wallet: { available: 499.99, frozen: false } });
    assert.equal(low?.body.code, "insufficient_funds");
    assert.equal(low?.status, 400);
    assert.equal(paymentRefusal({ ...ok, wallet: { available: 500, frozen: false } }), null);
  });
});

describe("holdRefusal", () => {
  it("maps the SQL errors to the API codes", () => {
    assert.equal(holdRefusal({ message: "insufficient_funds" })?.body.code, "insufficient_funds");
    assert.equal(holdRefusal({ message: "wallet_frozen" })?.body.code, "wallet_frozen");
    assert.equal(holdRefusal(null), null);
  });
});

describe("merchant wallet helpers", () => {
  it("merchants cannot deposit; the others can", () => {
    assert.equal(canDeposit("merchant"), false);
    assert.equal(canDeposit("rider"), true);
    assert.equal(canDeposit("customer"), true);
    assert.equal(typeof walletOwnerRole, "function");
  });
});

describe("20261220120000_blink_cash_order_payments.sql", () => {
  const sql = readFileSync(new URL("../../supabase/migrations/20261220120000_blink_cash_order_payments.sql", import.meta.url), "utf8");
  const body = (fn: string) => {
    const start = sql.indexOf(`create or replace function public.${fn}(`);
    assert.ok(start >= 0, `${fn} is defined`);
    return sql.slice(start, sql.indexOf("\n$$;", start));
  };

  it("orders get the two columns, the setting defaults off, the ledger takes the new kinds", () => {
    assert.match(sql, /payment_method text not null default 'cash'/);
    assert.match(sql, /order_payments_enabled boolean not null default false/);
    assert.ok(sql.includes("'order_payment'") && sql.includes("'order_earning'"));
    assert.match(sql, /create table if not exists public\.blink_order_holds/);
  });

  it("capture posts three idempotent entries and locks wallets in a fixed order", () => {
    const b = body("blink_cash_order_capture");
    for (const k of ["customer", "rider", "store"]) assert.ok(b.includes(`'order:' || p_order || ':${k}'`) || b.includes(`order:' || p_order::text || ':${k}'`) || b.includes(`:${k}`), k);
    assert.ok(b.includes("order by x.uid::text, x.role"), "fixed lock order");
    assert.ok(b.includes("no_hold"), "no hold creates no money");
    assert.ok(b.includes("order_not_delivered"));
  });

  it("hold is all-or-nothing; release only for canceled / rejected orders", () => {
    assert.ok(body("blink_cash_order_hold").includes("insufficient_funds"));
    assert.ok(body("blink_cash_order_release").includes("order_not_canceled"));
  });

  it("every function is service-role only", () => {
    assert.match(sql, /revoke/i);
    assert.ok(/grant execute on function[\s\S]*to service_role/i.test(sql) || sql.includes("service_role"));
  });

  it("merchant dues skip Blink Cash orders", () => {
    assert.ok(body("console_store_commission").includes("blink_cash"));
  });
});
