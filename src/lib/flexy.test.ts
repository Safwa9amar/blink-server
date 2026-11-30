import assert from "node:assert/strict";
import test from "node:test";
import {
  detectOperator,
  isFailureVerdict,
  maskKey,
  matchesOperator,
  merchantErrorCode,
  merchantPrice,
  nationalNumber,
  needsReconcile,
  parseFlexyDbError,
  plainTopupProviderAmount,
  toProviderPhone,
  validTopupValue,
  verdictFromProvider,
} from "./flexy";

test("pricing: face x (1 - commission), 2dp, default 0 = face", () => {
  assert.equal(merchantPrice(1000, 0), 1000);
  assert.equal(merchantPrice(1000, 2.5), 975);
  assert.equal(merchantPrice(333, 1.5), 328.01); // 328.005 -> 328.01
  assert.equal(merchantPrice(100, NaN), 100);
  assert.equal(merchantPrice(100, -5), 100);
  assert.ok(merchantPrice(100, 150) > 0); // clamped, never free
  assert.equal(plainTopupProviderAmount(1000, 2.5), 975);
});

test("phone normalisation accepts local, +213, 00213, spaces", () => {
  for (const v of ["0555123456", "0555 12 34 56", "+213 555 12 34 56", "+213555123456", "00213555123456", "555123456", "0555-12-34-56"]) {
    assert.equal(nationalNumber(v), "555123456", v);
  }
  for (const v of ["", "abc", "055512345", "0155123456", "05551234567", "+33612345678"]) assert.equal(nationalNumber(v), null, v);
});

test("provider phone: with or without the leading 0 (both tested, one switch)", () => {
  assert.equal(toProviderPhone("555123456", false), "555123456");
  assert.equal(toProviderPhone("555123456", true), "0555123456");
});

const ooredoo = { first_number: ["05"], number_length: [10] };
test("operator match: prefixes and lengths with or without the 0", () => {
  assert.equal(matchesOperator("555123456", ooredoo, "ooredoo"), true); // length 10 counts the 0
  assert.equal(matchesOperator("555123456", { first_number: ["5"], number_length: [9] }), true);
  assert.equal(matchesOperator("655123456", ooredoo, "ooredoo"), false);
  assert.equal(matchesOperator("555123456", { first_number: [], number_length: [] }, "ooredoo"), true); // fallback prefixes
  assert.equal(matchesOperator("755123456", { first_number: [], number_length: [] }, "ooredoo"), false);
  const ops = [
    { key: "mobilis", first_number: ["06"], number_length: [10] },
    { key: "djezzy", first_number: ["07"], number_length: [10] },
    { key: "ooredoo", first_number: ["05"], number_length: [10] },
  ];
  assert.equal(detectOperator("771234567", ops), "djezzy");
  assert.equal(detectOperator("661234567", ops), "mobilis");
  assert.equal(detectOperator("461234567", ops), null);
});

test("top-up value 10..5000 integer", () => {
  assert.equal(validTopupValue(10), true);
  assert.equal(validTopupValue(5000), true);
  assert.equal(validTopupValue(9), false);
  assert.equal(validTopupValue(5001), false);
  assert.equal(validTopupValue(10.5), false);
});

test("provider status -> verdict never refunds on an unknown word", () => {
  assert.equal(verdictFromProvider("sent"), "sent");
  assert.equal(verdictFromProvider("FAILED"), "failed");
  assert.equal(verdictFromProvider("rejected"), "rejected");
  assert.equal(verdictFromProvider("expired"), "expired");
  assert.equal(verdictFromProvider("processing"), "pending");
  assert.equal(verdictFromProvider(undefined), "pending");
  assert.equal(isFailureVerdict("pending"), false);
  assert.equal(isFailureVerdict("rejected"), true);
});

test("error codes shown to the merchant", () => {
  assert.equal(merchantErrorCode("insufficient_provider_balance"), "service_unavailable");
  assert.equal(merchantErrorCode("invalid_number"), "invalid_number");
  assert.equal(merchantErrorCode("number_cooldown"), "number_cooldown");
  assert.equal(merchantErrorCode("bad_request"), "order_failed");
});

test("masking shows the last 4 only", () => {
  assert.equal(maskKey("AAAA-1111-BBBB-2222"), "••••2222");
  assert.equal(maskKey(null), null);
  assert.equal(maskKey(""), null);
});

test("reconcile when open for more than 2 minutes", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  const row = (status: string, ageS: number) => ({ status, created_at: new Date(now - ageS * 1000).toISOString(), updated_at: "" });
  assert.equal(needsReconcile(row("pending", 60), now), false);
  assert.equal(needsReconcile(row("pending", 121), now), true);
  assert.equal(needsReconcile(row("unknown", 300), now), true);
  assert.equal(needsReconcile(row("sent", 900), now), false);
  assert.equal(needsReconcile(row("refunded", 900), now), false);
});

test("SQL error parsing", () => {
  assert.deepEqual(parseFlexyDbError("POS|insufficient_balance|Not enough Blink Cash"), { code: "insufficient_balance", message: "Not enough Blink Cash" });
  assert.equal(parseFlexyDbError("boom"), null);
});
