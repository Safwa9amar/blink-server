import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { directCreatePayload, directDeletePayload, poCreatePayload, poDeletePayload, poReceivePayload, receiveRefusalText, rpcRefusal } from "./pos-sync-purchases";

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("rpcRefusal", () => {
  it("turns a live SQL error into a refusal with its group", () => {
    const o = rpcRefusal("op-1", "po.receive", "code:over_receive:Rice", { entity_id: "p" })!;
    assert.equal(o.status, "rejected");
    assert.equal((o as { code: string }).code, "over_receive");
    assert.deepEqual(o.result, { group: "op-1" });
    assert.equal(o.issues![0].kind, "operation_refused");
    assert.equal(o.issues![0].details.arg, "Rice");
    assert.equal(o.issues![0].details.op_kind, "po.receive");
  });
  it("knows codes the message table does not, and leaves anything else to be retried", () => {
    assert.equal((rpcRefusal("op", "k", "code:batch_already_used:Some of this purchase was already sold", {}) as { code: string }).code, "batch_already_used");
    assert.equal(rpcRefusal("op", "k", "connection reset", {}), null);
  });
  it("a value the database cannot store is refused, not retried forever", () => {
    assert.equal((rpcRefusal("op", "k", "invalid input syntax for type uuid", {}, "22P02") as { code: string }).code, "unrecordable");
  });
});

describe("purchase payloads", () => {
  it("po.create: client id, supplier, lines; a payment only with receive_now", () => {
    const ok = poCreatePayload.safeParse({ po_id: u(1), supplier_id: u(2), items: [{ product_id: u(3), quantity: 10, cost_price: 80 }], receive_now: true, payment: { mode: "partial", amount: 100 } });
    assert.equal(ok.success, true);
    const base = { po_id: u(1), supplier_id: u(2), items: [{ product_id: u(3), quantity: 1, cost_price: 1 }], receive_now: true, payment: { mode: "full" as const } };
    assert.equal(poCreatePayload.safeParse({ ...base, payment_id: u(9) }).success, true);
    assert.equal(poCreatePayload.safeParse({ ...base, payment_id: "nope" }).success, false);
    assert.equal(poCreatePayload.safeParse(base).success, true);
    assert.equal(poCreatePayload.safeParse({ po_id: u(1), supplier_id: u(2), items: [] }).success, false);
    assert.equal(poCreatePayload.safeParse({ po_id: u(1), supplier_id: u(2), items: [{ product_id: u(3), quantity: 1, cost_price: 1 }], payment: { mode: "full" } }).success, false);
  });
  it("po.receive names lines by product", () => {
    assert.equal(poReceivePayload.safeParse({ po_id: u(1), lines: [{ product_id: u(3), received_now: 4, expiry_date: "2026-12-30" }] }).success, true);
    assert.equal(poReceivePayload.safeParse({ po_id: u(1), lines: [{ product_id: u(3), received_now: 0 }] }).success, false);
  });
  it("direct purchase and deletes", () => {
    assert.equal(directCreatePayload.safeParse({ purchase_id: u(1), vendor_name: "Corner shop", items: [{ product_id: u(3), quantity: 6, cost_price: 150, new_pos_price: 190 }] }).success, true);
    assert.equal(directDeletePayload.safeParse({ purchase_id: u(1) }).success, true);
    assert.equal(poDeletePayload.safeParse({ po_id: u(1) }).success, true);
  });
  it("explains an over-receipt as a possible double delivery", () => {
    assert.match(receiveRefusalText("over_receive", "Rice"), /Rice/);
    assert.equal(receiveRefusalText("po_cancelled", null), "po_cancelled");
  });
});
