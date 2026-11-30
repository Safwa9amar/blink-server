import assert from "node:assert/strict";
import test from "node:test";
import { ChargilyProError } from "./chargily-pro";
import { dispatchTopup, dispatchVoucher, reconcileOrder, type DispatchOrder, type SettleArgs, type SettleFn } from "./flexy-dispatch";

/** An in-memory mirror of the flexy_settle SQL rules (the SQL is the truth; this pins the contract the TS relies on). */
function fakeLedger(price = 100, start = 1000) {
  const o = { status: "pending", refunds: 0, balance: start - price, key: null as string | null, calls: [] as SettleArgs[] };
  const settle: SettleFn = async (_id, a) => {
    o.calls.push(a);
    const failure = a.status === "failed" || a.status === "rejected" || a.status === "expired";
    if (o.status === "sent") return { status: o.status, changed: false, refunded: false, conflict: failure };
    if (o.status === "refunded") return { status: o.status, changed: false, refunded: false, conflict: a.status === "sent" };
    if (a.status === "pending" || a.status === "unknown") {
      const changed = o.status !== a.status;
      o.status = a.status;
      return { status: o.status, changed, refunded: false, conflict: false };
    }
    if (a.status === "sent") {
      o.status = "sent";
      o.key = a.voucher_key ?? null;
      return { status: "sent", changed: true, refunded: false, conflict: false };
    }
    o.refunds++;
    o.balance += price;
    o.status = "refunded";
    return { status: "refunded", changed: true, refunded: true, conflict: false };
  };
  return { o, settle };
}

const order = (over: Partial<DispatchOrder> = {}): DispatchOrder => ({
  id: "11111111-1111-4111-8111-111111111111",
  kind: "topup",
  operator: "djezzy",
  mode: "prepaid",
  phone: "0771234567",
  voucher_name: null,
  quantity: 1,
  face_value: 100,
  customer_name: "Shop",
  created_at: new Date(Date.now() - 600_000).toISOString(),
  ...over,
});
const cfg = { keepLeadingZero: false, timeZone: "UTC", now: () => new Date("2025-01-01T12:00:00Z") };
const refuse = (status: number) => { throw Object.assign(new ChargilyProError("m", status === 422 ? "invalid_number" : "insufficient_provider_balance", "definitive", status)); };

test("top-up accepted: stays pending, nothing settled, Chargily gets the exact payload", async () => {
  const { o, settle } = fakeLedger();
  let body: any;
  const r = await dispatchTopup(order(), { createTopup: async (b) => { body = b; return { status: true }; } }, settle, { ...cfg, webhookUrl: "https://api/webhooks/chargily-pro" });
  assert.equal(r.outcome, "accepted");
  assert.equal(o.calls.length, 0);
  assert.equal(body.request_number, order().id);
  assert.equal(body.phone_number, "771234567");
  assert.equal(body.created_at, "2025-01-01 12:00:00");
  assert.equal(body.webhook_url, "https://api/webhooks/chargily-pro");
});

test("definitive refusal (422) refunds immediately, once", async () => {
  const { o, settle } = fakeLedger();
  const r = await dispatchTopup(order(), { createTopup: async () => refuse(422) }, settle, cfg);
  assert.equal(r.outcome, "refused");
  assert.equal(o.status, "refunded");
  assert.equal(o.refunds, 1);
  assert.equal(o.balance, 1000);
  assert.equal(o.calls[0].error_code, "invalid_number");
});

test("provider out of balance (402) is 'service unavailable' to the merchant but still refunds", async () => {
  const { o, settle } = fakeLedger();
  const r = await dispatchTopup(order(), { createTopup: async () => refuse(402) }, settle, cfg);
  assert.deepEqual(r, { outcome: "refused", code: "service_unavailable" });
  assert.equal(o.refunds, 1);
});

test("UNKNOWN outcome (network / timeout / 5xx / 409) does NOT refund", async () => {
  for (const err of [
    new ChargilyProError("x", "network", "unknown", null),
    new ChargilyProError("x", "provider_error", "unknown", 502),
    new ChargilyProError("x", "duplicate", "unknown", 409),
    new Error("boom"),
  ]) {
    const { o, settle } = fakeLedger();
    const r = await dispatchTopup(order(), { createTopup: async () => { throw err; } }, settle, cfg);
    assert.equal(r.outcome, "unknown");
    assert.equal(o.status, "unknown");
    assert.equal(o.refunds, 0);
    assert.equal(o.balance, 900); // still debited
  }
});

test("voucher: key returned -> sent; refusal -> refunded; 201 without key / network -> unknown, no refund", async () => {
  const v = order({ kind: "voucher", voucher_name: "Idoom 1000", face_value: 1000 });
  let a = fakeLedger();
  assert.equal((await dispatchVoucher(v, { buyVoucher: async () => ({ voucher_serial: "S", voucher_key: "K-1234" }) }, a.settle)).outcome, "sent");
  assert.equal(a.o.status, "sent");
  assert.equal(a.o.key, "K-1234");

  a = fakeLedger();
  await dispatchVoucher(v, { buyVoucher: async () => refuse(402) }, a.settle);
  assert.equal(a.o.refunds, 1);
  assert.equal(a.o.calls[0].error_code, "out_of_stock");

  a = fakeLedger();
  await dispatchVoucher(v, { buyVoucher: async () => ({ voucher_serial: null, voucher_key: null }) }, a.settle);
  assert.equal(a.o.status, "unknown");
  assert.equal(a.o.refunds, 0);

  a = fakeLedger();
  await dispatchVoucher(v, { buyVoucher: async () => { throw new ChargilyProError("t", "network", "unknown", null); } }, a.settle);
  assert.equal(a.o.refunds, 0);
});

test("settle idempotency: a failed verdict delivered twice (webhook retry + poll) refunds once", async () => {
  const { o, settle } = fakeLedger();
  const id = order().id;
  await settle(id, { status: "failed" });
  await settle(id, { status: "rejected" });
  await settle(id, { status: "failed" });
  assert.equal(o.refunds, 1);
  assert.equal(o.balance, 1000);
  // and a late "sent" after the refund never un-refunds
  const late = await settle(id, { status: "sent" });
  assert.equal(late.conflict, true);
  assert.equal(o.status, "refunded");
});

test("a late failure after 'sent' is ignored (money was delivered)", async () => {
  const { o, settle } = fakeLedger();
  await settle(order().id, { status: "sent" });
  const r = await settle(order().id, { status: "failed" });
  assert.equal(r.conflict, true);
  assert.equal(o.refunds, 0);
});

test("reconcile top-up: sent / failed / pending map; refusal on a young unknown 404 does not refund", async () => {
  const q = (status: string) => ({ getTopup: async () => ({ request_number: "r", status }), getSoldVouchers: async () => ({}) });
  let a = fakeLedger();
  await reconcileOrder(order(), q("sent"), a.settle);
  assert.equal(a.o.status, "sent");
  a = fakeLedger();
  await reconcileOrder(order(), q("expired"), a.settle);
  assert.equal(a.o.refunds, 1);
  a = fakeLedger();
  await reconcileOrder(order(), q("pending"), a.settle);
  assert.equal(a.o.refunds, 0);

  const notFound = { getTopup: async () => { throw new ChargilyProError("nf", "not_found", "definitive", 404); }, getSoldVouchers: async () => ({}) };
  a = fakeLedger();
  await reconcileOrder(order({ created_at: new Date().toISOString() }), notFound, a.settle); // 0 s old
  assert.equal(a.o.refunds, 0);
  a = fakeLedger();
  await reconcileOrder(order(), notFound, a.settle); // 10 min old: the request never landed
  assert.equal(a.o.refunds, 1);

  a = fakeLedger();
  const down = { getTopup: async () => { throw new ChargilyProError("x", "network", "unknown", null); }, getSoldVouchers: async () => ({}) };
  assert.deepEqual(await reconcileOrder(order(), down, a.settle), { checked: false });
  assert.equal(a.o.refunds, 0);
});

test("reconcile voucher: found in /voucher/sold -> sent with the key; missing -> left alone", async () => {
  const v = order({ kind: "voucher" });
  let a = fakeLedger();
  await reconcileOrder(v, { getTopup: async () => null, getSoldVouchers: async () => ({ [v.id]: "KEY-9999" }) }, a.settle);
  assert.equal(a.o.status, "sent");
  assert.equal(a.o.key, "KEY-9999");
  a = fakeLedger();
  await reconcileOrder(v, { getTopup: async () => null, getSoldVouchers: async () => ({}) }, a.settle);
  assert.equal(a.o.calls.length, 0);
  assert.equal(a.o.refunds, 0);
});
