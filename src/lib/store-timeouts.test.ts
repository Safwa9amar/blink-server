import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isStorePendingTimeout,
  isStoreSearchExpired,
  STORE_SEARCH_TIMEOUT_MS,
  storeSearchLiveAt,
} from "./store-timeouts";

const T0 = Date.parse("2026-12-27T10:00:00.000Z");
const ago = (ms: number) => new Date(T0 - ms).toISOString();

const order = (o: Record<string, unknown> = {}) => ({
  id: "o1",
  type: "merchant",
  status: "searching",
  merchant_status: "ready",
  rider_id: null,
  checkout_id: null,
  created_at: ago(STORE_SEARCH_TIMEOUT_MS + 60_000),
  scheduled_at: null,
  accepted_at: null,
  ...o,
});

describe("storeSearchLiveAt", () => {
  it("uses the latest of created_at, scheduled_at and accepted_at", () => {
    const created = ago(60 * 60_000);
    const scheduled = ago(15 * 60_000);
    const accepted = ago(5 * 60_000);
    assert.equal(storeSearchLiveAt(order({ created_at: created, scheduled_at: scheduled, accepted_at: accepted })), T0 - 5 * 60_000);
    assert.equal(storeSearchLiveAt(order({ created_at: created, scheduled_at: scheduled })), T0 - 15 * 60_000);
    assert.equal(storeSearchLiveAt(order({ created_at: created })), T0 - 60 * 60_000);
  });
});

describe("isStoreSearchExpired", () => {
  it("expires a merchant or shopper order searching too long without a rider", () => {
    assert.equal(isStoreSearchExpired(order({ type: "merchant" }), T0), true);
    assert.equal(isStoreSearchExpired(order({ type: "shopper", merchant_status: "rejected" }), T0), true);
  });

  it("does not expire courier or ride requests (they have their own windows)", () => {
    assert.equal(isStoreSearchExpired(order({ type: "courier" }), T0), false);
    assert.equal(isStoreSearchExpired(order({ type: "ride" }), T0), false);
  });

  it("does not expire orders within the window, already assigned, or no longer searching", () => {
    assert.equal(isStoreSearchExpired(order({ created_at: ago(STORE_SEARCH_TIMEOUT_MS - 1) }), T0), false);
    assert.equal(isStoreSearchExpired(order({ rider_id: "r1" }), T0), false);
    assert.equal(isStoreSearchExpired(order({ status: "processing" }), T0), false);
    assert.equal(isStoreSearchExpired(order({ status: "canceled" }), T0), false);
  });

  it("restarts the clock from scheduled_at / accepted_at when the order goes live later", () => {
    assert.equal(isStoreSearchExpired(order({ scheduled_at: ago(5 * 60_000) }), T0), false);
    assert.equal(isStoreSearchExpired(order({ accepted_at: ago(5 * 60_000) }), T0), false);
    assert.equal(isStoreSearchExpired(order({ scheduled_at: ago(30 * 60_000) }), T0), true);
  });
});

describe("isStorePendingTimeout", () => {
  const pending = (o: Record<string, unknown> = {}) =>
    order({ status: "processing", merchant_status: "pending", created_at: ago(11 * 60_000), ...o });

  it("expires a store that never answered, checkout or single order", () => {
    assert.equal(isStorePendingTimeout(pending(), T0), true);
    assert.equal(isStorePendingTimeout(pending({ checkout_id: "c1" }), T0), true);
  });

  it("does not expire an answered, canceled or fresh order", () => {
    assert.equal(isStorePendingTimeout(pending({ merchant_status: "accepted" }), T0), false);
    assert.equal(isStorePendingTimeout(pending({ status: "canceled" }), T0), false);
    assert.equal(isStorePendingTimeout(pending({ created_at: ago(5 * 60_000) }), T0), false);
  });
});
