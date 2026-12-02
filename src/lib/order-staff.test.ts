import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allowedStaffTransitions,
  averageRating,
  canCompensate,
  compensationAmount,
  compensationCap,
  customerCancelReason,
  needsSuperAdmin,
  offerBlock,
  withinCap,
} from "./order-staff";

const store = { type: "merchant", status: "searching", merchant_status: "accepted", rider_id: null, store_driver_id: null };

describe("offerBlock", () => {
  it("lets an accepted store order or a searching courier through", () => {
    assert.equal(offerBlock(store), null);
    assert.equal(offerBlock({ ...store, status: "processing", merchant_status: "ready" }), null);
    assert.equal(offerBlock({ type: "courier", status: "searching" }), null);
    assert.equal(offerBlock({ type: "ride", status: "searching" }), null);
  });
  it("refuses a checkout member with code checkout", () => {
    assert.equal(offerBlock({ ...store, checkout_id: "c" })?.code, "checkout");
  });
  it("refuses a store that hasn't accepted, and an order with a rider", () => {
    assert.equal(offerBlock({ ...store, merchant_status: "pending" })?.code, "not_offerable");
    assert.equal(offerBlock({ ...store, rider_id: "r" })?.code, "has_rider");
    assert.equal(offerBlock({ ...store, store_driver_id: "d" })?.code, "has_rider");
  });
  it("needs searching for courier and ride", () => {
    assert.equal(offerBlock({ type: "courier", status: "heading_to_store" })?.code, "not_offerable");
    assert.equal(offerBlock({ type: "ride", status: "processing" })?.code, "not_offerable");
  });
});

describe("allowedStaffTransitions", () => {
  it("never offers delivered or canceled", () => {
    for (const status of ["heading_to_store", "preparation", "pickup", "on_the_way"]) {
      const out = allowedStaffTransitions({ type: "merchant", status, rider_id: "r" });
      assert.ok(!out.includes("delivered") && !out.includes("canceled"), status);
    }
  });
  it("moves one step either way on a store order", () => {
    assert.deepEqual(allowedStaffTransitions({ type: "merchant", status: "preparation", rider_id: "r" }), [
      "heading_to_store",
      "pickup",
    ]);
    assert.deepEqual(allowedStaffTransitions({ type: "merchant", status: "on_the_way", rider_id: "r" }), ["pickup"]);
  });
  it("skips preparation on a courier", () => {
    assert.deepEqual(allowedStaffTransitions({ type: "courier", status: "heading_to_store", rider_id: "r" }), ["pickup"]);
  });
  it("only steps a ride back", () => {
    assert.deepEqual(allowedStaffTransitions({ type: "ride", status: "heading_to_store", rider_id: "r" }), []);
    assert.deepEqual(allowedStaffTransitions({ type: "ride", status: "on_the_way", rider_id: "r" }), ["pickup"]);
  });
  it("is empty without a holder, for a checkout member and for final orders", () => {
    assert.deepEqual(allowedStaffTransitions({ type: "merchant", status: "preparation" }), []);
    assert.deepEqual(allowedStaffTransitions({ type: "merchant", status: "preparation", rider_id: "r", checkout_id: "c" }), []);
    assert.deepEqual(allowedStaffTransitions({ type: "merchant", status: "delivered", rider_id: "r" }), []);
    assert.deepEqual(allowedStaffTransitions({ type: "merchant", status: "searching", rider_id: "r" }), []);
  });
  it("lets an own driver hold the order", () => {
    assert.deepEqual(allowedStaffTransitions({ type: "merchant", status: "heading_to_store", store_driver_id: "d" }), ["preparation"]);
  });
});

const delivered = {
  status: "delivered",
  total: 1350,
  delivery_fee: 250,
  items: [
    { name: "a", quantity: 2, unit_price: 300 },
    { name: "b", quantity: 1, unit_price: 500 },
  ],
};

describe("compensationAmount", () => {
  it("computes full / delivery_fee / items from the order", () => {
    assert.deepEqual(compensationAmount(delivered, { kind: "full" }), { ok: true, amount: 1350 });
    assert.deepEqual(compensationAmount(delivered, { kind: "delivery_fee" }), { ok: true, amount: 250 });
    assert.deepEqual(compensationAmount(delivered, { kind: "items", item_indexes: [0] }), { ok: true, amount: 600 });
    assert.deepEqual(compensationAmount(delivered, { kind: "items", item_indexes: [0, 1] }), { ok: true, amount: 1100 });
  });
  it("refuses bad item picks", () => {
    for (const item_indexes of [[], [2], [-1], [0, 0], [1.5]]) {
      const r = compensationAmount(delivered, { kind: "items", item_indexes });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, "invalid_items");
    }
  });
  it("needs a positive amount with at most 2 decimals for custom", () => {
    assert.deepEqual(compensationAmount(delivered, { kind: "custom", amount: 12.34 }), { ok: true, amount: 12.34 });
    for (const amount of [undefined, 0, -5, 1.005, NaN]) {
      const r = compensationAmount(delivered, { kind: "custom", amount });
      assert.equal(r.ok, false);
    }
  });
  it("has nothing to give when the delivery was free", () => {
    const r = compensationAmount({ ...delivered, delivery_fee: 0 }, { kind: "delivery_fee" });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "nothing_to_compensate");
  });
});

describe("cap and role", () => {
  it("caps a delivered order at its total and a canceled one at 500", () => {
    assert.equal(compensationCap(delivered), 1350);
    assert.equal(compensationCap({ status: "canceled", total: 9000 }), 500);
    assert.equal(compensationCap({ status: "merchant_rejected", total: 100 }), 500);
    assert.equal(compensationCap({ status: "on_the_way", total: 100 }), null);
  });
  it("counts earlier compensations", () => {
    assert.deepEqual(withinCap(delivered, 0, 1350), { ok: true });
    assert.deepEqual(withinCap(delivered, 600, 750), { ok: true });
    assert.deepEqual(withinCap(delivered, 600, 750.01), { ok: false, remaining: 750 });
    assert.deepEqual(withinCap({ status: "canceled", total: 900 }, 300, 201), { ok: false, remaining: 200 });
    assert.deepEqual(withinCap({ status: "searching", total: 900 }, 0, 1), { ok: false, remaining: 0 });
  });
  it("sends amounts above 5,000 to a super admin", () => {
    assert.equal(needsSuperAdmin(5000), false);
    assert.equal(needsSuperAdmin(5000.01), true);
  });
  it("compensates only final orders", () => {
    assert.equal(canCompensate("delivered"), true);
    assert.equal(canCompensate("canceled"), true);
    assert.equal(canCompensate("merchant_rejected"), true);
    assert.equal(canCompensate("searching"), false);
  });
});

describe("misc", () => {
  it("maps staff cancel reasons onto keys the customer app shows", () => {
    assert.equal(customerCancelReason("no_rider"), "no_rider");
    assert.equal(customerCancelReason("customer_request"), "changed_mind");
    assert.equal(customerCancelReason("fraud"), "other");
    assert.equal(customerCancelReason("store_unavailable"), "other");
  });
  it("averages ratings", () => {
    assert.equal(averageRating([5, 4, null]), 4.5);
    assert.equal(averageRating([]), null);
  });
});
