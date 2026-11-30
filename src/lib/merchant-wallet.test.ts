import assert from "node:assert/strict";
import test from "node:test";
import { posRoleAllowed } from "./pos-auth";
import { posReturnUrl, amountMatches } from "./payments/core";
import {
  cleanSearch,
  creditMerchantTopup,
  flexyOrderSearchFilter,
  flexyTotals,
  merchantTopupPost,
  pageRange,
  sortMerchants,
  topupMetadata,
  topupQuote,
  userSearchFilter,
  validTopupAmount,
  walletOrEmpty,
  type PaymentLike,
  type WalletPost,
} from "./merchant-wallet";

const payment = (over: Partial<PaymentLike> = {}): PaymentLike => ({
  id: "11111111-1111-1111-1111-111111111111",
  user_id: "22222222-2222-2222-2222-222222222222",
  amount: 5100,
  metadata: topupMetadata(topupQuote(5000, 100)),
  ...over,
});

// A fake ledger with blink_wallet_post's replay semantics (same idempotency key -> the entry already posted).
function fakeLedger() {
  const entries = new Map<string, WalletPost>();
  let balance = 0;
  return {
    post: async (a: WalletPost) => {
      if (!entries.has(a.p_idem)) {
        entries.set(a.p_idem, a);
        balance += a.p_amount;
      }
      return { error: null };
    },
    get balance() {
      return balance;
    },
    count: () => entries.size,
  };
}

test("a paid top-up credits the NET amount (fees stay with Blink)", () => {
  const post = merchantTopupPost(payment())!;
  assert.equal(post.p_amount, 5000);
  assert.equal(post.p_kind, "topup_online");
  assert.equal(post.p_role, "merchant");
  assert.equal(post.p_idem, "merchant_topup:11111111-1111-1111-1111-111111111111");
});

test("a replayed webhook / sync / late recovery credits exactly once", async () => {
  const l = fakeLedger();
  for (let i = 0; i < 4; i++) assert.equal(await creditMerchantTopup(payment(), l.post), true);
  assert.equal(l.count(), 1);
  assert.equal(l.balance, 5000);
  // Another payment is another credit.
  await creditMerchantTopup(payment({ id: "33333333-3333-3333-3333-333333333333" }), l.post);
  assert.equal(l.balance, 10000);
});

test("an inconsistent row is never credited", async () => {
  const l = fakeLedger();
  // credit + fees != what was charged
  assert.equal(merchantTopupPost(payment({ amount: 9999 })), null);
  assert.equal(merchantTopupPost(payment({ metadata: {} })), null);
  assert.equal(merchantTopupPost(payment({ metadata: { credit_amount: -5, fees: 0 } })), null);
  assert.equal(merchantTopupPost(payment({ metadata: { credit_amount: "x", fees: 0 } })), null);
  assert.equal(await creditMerchantTopup(payment({ amount: 9999 }), l.post), false);
  assert.equal(l.count(), 0);
  // an RPC failure reports false (fulfil then leaves the payment unpaid for the next sync)
  assert.equal(await creditMerchantTopup(payment(), async () => ({ error: { message: "boom" } })), false);
});

test("a provider that charges another currency is checked against the dinar base", () => {
  const p = payment({ amount: 20.4, metadata: { ...topupMetadata(topupQuote(5000, 100)), base_amount: 5100, base_currency: "DZD", dzd_rate: 250 } });
  assert.equal(merchantTopupPost(p)?.p_amount, 5000);
});

test("an amount mismatch from the provider is refused before any credit (fulfil's gate)", () => {
  const expected = { amount: 5100, currency: "DZD" };
  assert.equal(amountMatches(expected, { amount: 5100, currency: "dzd" }), true);
  assert.equal(amountMatches(expected, { amount: 5000, currency: "DZD" }), false);
  assert.equal(amountMatches(expected, { amount: 5100, currency: "EUR" }), false);
});

test("top-up amounts: whole dinars, 500-200000", () => {
  for (const ok of [500, 1000, 200000]) assert.equal(validTopupAmount(ok), true);
  for (const bad of [499, 200001, 1000.5, 0, -1000, NaN]) assert.equal(validTopupAmount(bad), false);
  assert.deepEqual(topupQuote(1000, 20), { amount: 1000, fees: 20, total: 1020 });
});

test("owner-only gate: only the owner (no staff row) passes an empty role list", () => {
  assert.equal(posRoleAllowed(null, []), true);
  assert.equal(posRoleAllowed({ role: "manager" }, []), false);
  assert.equal(posRoleAllowed({ role: "cashier" }, []), false);
});

test("POS return url is built from the configured origin only", () => {
  assert.equal(posReturnUrl("https://pos.blink.dz/", "abc", "success"), "https://pos.blink.dz/flexy/wallet?payment=abc&outcome=success");
  assert.equal(posReturnUrl("https://pos.blink.dz", "a b", "failure"), "https://pos.blink.dz/flexy/wallet?payment=a%20b&outcome=failure");
});

test("search terms are sanitized for PostgREST filters", () => {
  assert.equal(cleanSearch("  a%b_c,d(e)\\f*  "), "a b c d e f");
  assert.equal(userSearchFilter("%,"), null);
  assert.equal(userSearchFilter("ali"), "first_name.ilike.%ali%,last_name.ilike.%ali%,phone_number.ilike.%ali%,email.ilike.%ali%");
  assert.ok(!userSearchFilter("x),id.eq.1")!.includes("),id"));
  assert.equal(flexyOrderSearchFilter("", ["u"], []), null);
  assert.equal(flexyOrderSearchFilter("0555", ["u1", "u2"], ["s1"]), "phone.ilike.%0555%,voucher_name.ilike.%0555%,operator.ilike.%0555%,merchant_id.in.(u1,u2),store_id.in.(s1)");
  const many = Array.from({ length: 500 }, (_, i) => `id${i}`);
  assert.ok(flexyOrderSearchFilter("x", many, many)!.length < 1500);
});

test("pagination range", () => {
  assert.deepEqual(pageRange(1, 20), [0, 19]);
  assert.deepEqual(pageRange(3, 20), [40, 59]);
});

test("flexy totals: delivered orders, margin = sum(price - provider_amount)", () => {
  const t = flexyTotals([
    { face_value: 1000, price: 980, provider_amount: 970 },
    { face_value: 500, price: 490, provider_amount: 485.5 },
    { face_value: 200, price: 196, provider_amount: null },
  ]);
  assert.deepEqual(t, { count: 3, face_value: 1700, price: 1666, provider_amount: 1455.5, blink_margin: 14.5 });
  assert.deepEqual(flexyTotals([]), { count: 0, face_value: 0, price: 0, provider_amount: 0, blink_margin: 0 });
});

test("merchant list: balance desc then name; no wallet = empty active", () => {
  const sorted = sortMerchants([
    { name: "Zed", balance: 0 },
    { name: "amine", balance: 0 },
    { name: null, balance: 0 },
    { name: "Big", balance: 900 },
  ]);
  assert.deepEqual(sorted.map((m) => m.name), ["Big", "amine", "Zed", null]);
  assert.deepEqual(walletOrEmpty(undefined), { balance: 0, held: 0, status: "active" });
  assert.deepEqual(walletOrEmpty({ balance: "12.5", held: "2", status: "frozen" }), { balance: 12.5, held: 2, status: "frozen" });
});
