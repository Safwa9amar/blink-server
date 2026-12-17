import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withExtraEntries } from "./blink-cash-admin";
import { openingAmount, postedFingerprint } from "./wallet-backfill";
import { walletError, walletErrorCode, walletErrorExtras, WALLET_ERROR_CODES, WALLET_ERROR_HTTP } from "./wallet";

const raised = (message: string) => ({ message, code: "P0001" });

describe("walletErrorCode", () => {
  it("recognises every code the SQL functions raise", () => {
    for (const code of WALLET_ERROR_CODES) assert.equal(walletErrorCode(raised(code)), code);
  });

  it("ignores other Postgres errors and unknown messages", () => {
    assert.equal(walletErrorCode(null), null);
    assert.equal(walletErrorCode({ message: "insufficient_funds", code: "23505" }), null);
    assert.equal(walletErrorCode(raised("something else")), null);
    assert.equal(walletErrorCode({ message: "not_found" }), "not_found"); // no code on the error: message decides
  });
});

describe("walletError → HTTP", () => {
  it("maps the codes to the statuses the spec lists", () => {
    const status = (code: string) => walletError(raised(code))?.status;
    assert.equal(status("insufficient_funds"), 400);
    assert.equal(status("wallet_frozen"), 403);
    assert.equal(status("wrong_agent"), 403);
    assert.equal(status("not_pending"), 409);
    assert.equal(status("not_completed"), 409);
    assert.equal(status("not_in_review"), 409);
    assert.equal(status("expired"), 410);
    assert.equal(status("not_found"), 404);
  });

  it("maps the hardening codes", () => {
    const status = (code: string) => walletError(raised(code))?.status;
    assert.equal(status("invalid_amount"), 400);
    assert.equal(status("limit_daily"), 400);
    assert.equal(status("limit_monthly"), 400);
    assert.equal(status("own_transaction"), 403);
    assert.equal(status("agent_limit_reached"), 409);
    assert.equal(status("agent_processing"), 409);
  });

  it("reaches limit / used / total_dues / retry_after through the error details", () => {
    const withDetails = (message: string, details: string) => ({ message, code: "P0001", details });
    assert.deepEqual(walletError(withDetails("limit_daily", '{"limit":200000,"used":150000}'))?.body, {
      error: WALLET_ERROR_HTTP.limit_daily.message,
      code: "limit_daily",
      limit: 200000,
      used: 150000,
    });
    assert.deepEqual(walletErrorExtras({ details: '{"limit":50000,"total_dues":48000.5}' }), { limit: 50000, total_dues: 48000.5 });
    assert.deepEqual(walletErrorExtras({ details: '{"retry_after":240}' }), { retry_after: 240 });
    assert.deepEqual(walletErrorExtras({ details: "not json" }), {});
    assert.deepEqual(walletErrorExtras({ details: '{"limit":null,"used":"x"}' }), {});
    assert.deepEqual(walletErrorExtras(null), {});
  });

  it("carries the code in the body, and nothing for foreign errors", () => {
    assert.deepEqual(walletError(raised("expired"))?.body, {
      error: WALLET_ERROR_HTTP.expired.message,
      code: "expired",
    });
    assert.equal(walletError({ message: "boom", code: "XX000" }), null);
  });
});

describe("withExtraEntries (rider wallet before its backfill)", () => {
  it("shows a staff credit on a wallet with no other activity", () => {
    const empty = { total: 0, available: 0, pending: 0, currency: "DZD" };
    assert.deepEqual(withExtraEntries(empty, [{ kind: "adjustment", amount: "5000.00" }]), { ...empty, total: 5000, available: 5000 });
    assert.deepEqual(withExtraEntries(empty, []), empty);
  });

  it("equals the ledger balance the backfill produces, and keeps the pending hold", () => {
    const entries = [
      { kind: "deposit", amount: 1000 },
      { kind: "trip", amount: -7 },
      { kind: "adjustment", amount: -200 },
      { kind: "offer_bonus", amount: 100 },
      { kind: "reversal", amount: -100, idempotency_key: "reverse-bonus:x" },
      { kind: "reversal", amount: -1000, idempotency_key: "reverse:x" },
    ];
    const shown = withExtraEntries({ total: 4000, available: 3500, pending: 500 }, entries);
    const posted = entries.reduce((n, e) => n + e.amount, 0);
    assert.equal(shown.total, openingAmount(4000, entries) + posted);
    assert.deepEqual(shown, { total: 3800, available: 3300, pending: 500 });
  });
});

describe("openingAmount", () => {
  it("is the whole derived balance when nothing was posted", () => {
    assert.equal(openingAmount(12500, []), 12500);
  });

  it("subtracts what the ledger already posted", () => {
    assert.equal(
      openingAmount(12500, [
        { kind: "deposit", amount: 5000 },
        { kind: "trip", amount: -300 },
      ]),
      7800
    );
  });

  it("ignores adjustments and offer bonuses (derived never counts them) and the opening itself", () => {
    assert.equal(
      openingAmount(10000, [
        { kind: "adjustment", amount: 2000 },
        { kind: "offer_bonus", amount: 500 },
        { kind: "opening_balance", amount: 9000 },
        { kind: "deposit", amount: 1000 },
      ]),
      9000
    );
  });

  it("can be negative (a rider who owes Blink) and rounds to centimes", () => {
    assert.equal(openingAmount(-450, []), -450);
    assert.equal(openingAmount(100.1, [{ kind: "deposit", amount: "0.2" }]), 99.9);
  });
});

describe("postedFingerprint", () => {
  it("counts and sums the non-opening entries only", () => {
    const entries = [
      { kind: "opening_balance", amount: 999, idempotency_key: "opening:u" },
      { kind: "trip", amount: 100.1, idempotency_key: "trip:1" },
      { kind: "trip", amount: -20.05, idempotency_key: "trip:2" },
      { kind: "adjustment", amount: 5, idempotency_key: "adj:1" },
    ];
    assert.deepEqual(postedFingerprint(entries), { count: 3, sum: 85.05 });
    assert.deepEqual(postedFingerprint([]), { count: 0, sum: 0 });
  });
});
