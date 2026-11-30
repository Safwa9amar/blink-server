import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  ChargilyProError,
  createCatalogCache,
  createChargilyProClient,
  formatCreatedAt,
  mapChargilyError,
  parseProWebhook,
  verifyProWebhook,
} from "./chargily-pro";

const sign = (raw: string, secret: string) => createHmac("sha256", secret).update(raw, "utf8").digest("hex");

test("webhook signature: raw-body HMAC-SHA256, timing-safe, rejects tampering", () => {
  const raw = JSON.stringify({ payload: { request_number: "a", status: "sent" } });
  const sig = sign(raw, "s3cret");
  assert.equal(verifyProWebhook(raw, sig, "s3cret"), true);
  assert.equal(verifyProWebhook(raw, sig.toUpperCase(), "s3cret"), true);
  assert.equal(verifyProWebhook(raw + " ", sig, "s3cret"), false); // body re-serialised
  assert.equal(verifyProWebhook(raw, sig, "other"), false);
  assert.equal(verifyProWebhook(raw, "zz", "s3cret"), false);
  assert.equal(verifyProWebhook(raw, undefined, "s3cret"), false);
  assert.equal(verifyProWebhook(raw, sig, undefined), false);
});

test("webhook payload parsing", () => {
  assert.equal(parseProWebhook("not json"), null);
  assert.equal(parseProWebhook(JSON.stringify({ payload: { status: "sent" } })), null);
  assert.equal(parseProWebhook(JSON.stringify({ payload: { request_number: "x", status: "failed" } }))?.status, "failed");
});

test("error mapping: refusals are definitive, 409 / 5xx / odd statuses are unknown", () => {
  const cases: [number, string, "definitive" | "unknown"][] = [
    [400, "bad_request", "definitive"],
    [401, "provider_auth", "definitive"],
    [402, "insufficient_provider_balance", "definitive"],
    [403, "mode_inactive", "definitive"],
    [404, "not_found", "definitive"],
    [409, "duplicate", "unknown"],
    [410, "service_unavailable", "definitive"],
    [413, "number_cooldown", "definitive"],
    [422, "invalid_number", "definitive"],
    [429, "rate_limited", "definitive"],
    [500, "provider_error", "unknown"],
    [502, "provider_error", "unknown"],
    [418, "unknown_response", "unknown"],
  ];
  for (const [status, code, outcome] of cases) {
    const e = mapChargilyError(status, "m");
    assert.equal(e.code, code, String(status));
    assert.equal(e.outcome, outcome, String(status));
  }
});

const res = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

test("client: auth header, JSON body, error mapping, network error = unknown", async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const ok = createChargilyProClient({
    apiKey: "KEY",
    baseUrl: "https://x.test/api/v1/",
    fetchImpl: (async (url: any, init: any) => {
      seen = { url: String(url), init };
      return res(201, { message: "ok", status: true });
    }) as typeof fetch,
  });
  await ok.createTopup({ request_number: "r", customer_name: "c", phone_number: "555", value: 100, operator: "djezzy", mode: "prepaid", created_at: "2025-01-01 12:00:00" });
  assert.equal(seen!.url, "https://x.test/api/v1/topup/requests");
  assert.equal((seen!.init.headers as Record<string, string>)["X-Authorization"], "KEY");
  assert.equal(JSON.parse(String(seen!.init.body)).country_code, "DZ");

  const refused = createChargilyProClient({ apiKey: "K", fetchImpl: (async () => res(402, { message: "Insufficient balance", status: false })) as typeof fetch });
  await assert.rejects(refused.getBalance(), (e: ChargilyProError) => e.code === "insufficient_provider_balance" && e.outcome === "definitive");

  const down = createChargilyProClient({ apiKey: "K", fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  await assert.rejects(down.getBalance(), (e: ChargilyProError) => e.code === "network" && e.outcome === "unknown");

  const fiveXX = createChargilyProClient({ apiKey: "K", fetchImpl: (async () => res(503, "<html>")) as typeof fetch });
  await assert.rejects(fiveXX.getBalance(), (e: ChargilyProError) => e.outcome === "unknown");

  const buy = createChargilyProClient({ apiKey: "K", fetchImpl: (async () => res(201, { voucher_serial: "S", voucher_key: "K1", status: true })) as typeof fetch });
  assert.deepEqual(await buy.buyVoucher({ quantity: 1, voucher_name: "n", value: 1000, customer_name: "c", request_number: "r" }), { voucher_serial: "S", voucher_key: "K1" });
});

test("catalog cache: 10 min TTL, stale on error, optional parts degrade", async () => {
  let t = 0;
  let calls = 0;
  let fail = false;
  const client = {
    getOperators: async () => {
      calls++;
      if (fail) throw new Error("down");
      return [{ id: 1, name: "Djezzy", first_number: ["07"], number_length: [9], discount: 2 }];
    },
    getModes: async () => [],
    getVouchers: async () => { throw new Error("vouchers down"); },
    getCategories: async () => [],
  };
  const get = createCatalogCache(client as any, 1000, () => t);
  const a = await get();
  assert.equal(a.operators.length, 1);
  assert.deepEqual(a.vouchers, []);
  t = 500;
  await get();
  assert.equal(calls, 1);
  t = 2000;
  fail = true;
  assert.equal((await get()).operators.length, 1); // stale beats nothing
  assert.equal(calls, 2);
});

test("created_at is YYYY-MM-DD HH:MM:SS in the given zone", () => {
  const d = new Date("2025-01-01T11:00:05Z");
  assert.equal(formatCreatedAt(d, "UTC"), "2025-01-01 11:00:05");
  assert.equal(formatCreatedAt(d, "Africa/Algiers"), "2025-01-01 12:00:05");
  assert.equal(formatCreatedAt(new Date("2025-01-01T23:30:00Z"), "UTC"), "2025-01-01 23:30:00");
  assert.equal(formatCreatedAt(new Date("2025-01-01T00:00:00Z"), "UTC"), "2025-01-01 00:00:00");
});

// ─── Live catalog shapes (captured from https://pro.chargily.net/api/v1 on 2026-11-30) ──
import { normalizeModes, normalizeOperators, normalizeVouchers, providerCost, toNum } from "./chargily-pro";
import { matchesOperator } from "./flexy";

test("live operators: string lengths become numbers and non-DZ operators are dropped", () => {
  const ops = normalizeOperators([
    { id: 1, name: "Mobilis", country_code: "DZ", first_number: ["6"], number_length: ["9"], discount: 4, mode_discount: 1 },
    { id: 2, name: "Djezzy", country_code: "DZ", first_number: ["7"], number_length: ["9"], discount: 1, mode_discount: 1 },
    { id: 331, name: "Orange", country_code: "FR", first_number: ["6"], number_length: ["10"], discount: 0, mode_discount: 1 },
  ]);
  assert.deepEqual(ops.map((o) => o.name), ["Mobilis", "Djezzy"]);
  assert.deepEqual(ops[0].number_length, [9]);
  // The reported bug: 0697 19 97 74 rejected for Mobilis.
  assert.equal(matchesOperator("697199774", ops[0], "mobilis"), true);
  assert.equal(matchesOperator("697199774", ops[1], "djezzy"), false);
});

test("live modes: string values, 0/1 active flag", () => {
  const [m] = normalizeModes([{ id: 103, mode: "PixX", operator: "Mobilis", value: "50", amount: 1, discount: "4.00", operator_id: 1, is_active: 1, country_code: "DZ" }]);
  assert.equal(m.value, 50);
  assert.equal(m.discount, 4);
  assert.equal(m.is_active, true);
});

test("live vouchers: '100 DA' label parsed, label kept for the purchase", () => {
  const [v] = normalizeVouchers([{ id: 2, name: "Mobilis", value: "100 DA", amount: "100", discount: "3.00", card_category_id: 1, card_category_name: "Mobilis", country_code: "DZ", out_of_stock: true }]);
  assert.equal(v.value, 100);
  assert.equal(v.value_label, "100 DA");
  assert.equal(v.out_of_stock, true);
  assert.equal(providerCost(v.value, v.discount), 97);
});

test("toNum handles labels, commas and junk", () => {
  assert.equal(toNum("1 000 DA"), 1000);
  assert.equal(toNum("4,5"), 4.5);
  assert.equal(toNum(null), 0);
  assert.equal(toNum("abc"), 0);
});
