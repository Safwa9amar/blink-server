import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { posSyncPushBody, posSyncRescueBody } from "../validators/pos-sync";
import { SYNC_HANDLERS } from "./pos-sync-handlers";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const mkOp = (kind: string, n = 1, extra: object = {}) => ({ op_id: uuid(n), seq: n, kind, occurred_at: "2026-12-06T10:00:00.000Z", payload: {}, ...extra });
const push = (ops: unknown[]) => ({ device_id: uuid(900), device_now: "2026-12-06T10:00:00.000Z", ops });
const rescue = (ops: unknown[]) => ({ format: "blink-pos-rescue", version: 1, file_id: uuid(901), store_id: uuid(902), device_id: uuid(900), ops });

describe("pos sync validators accept every registered handler kind", () => {
  const kinds = Object.keys(SYNC_HANDLERS);
  it("has handlers registered", () => assert.ok(kinds.length > 0));
  it("push body accepts each handler kind", () => {
    for (const kind of kinds) {
      const r = posSyncPushBody.safeParse(push([mkOp(kind)]));
      assert.ok(r.success, `push rejected kind ${kind}: ${r.success ? "" : JSON.stringify(r.error.issues)}`);
    }
  });
  it("rescue body accepts each handler kind", () => {
    for (const kind of kinds) {
      const r = posSyncRescueBody.safeParse(rescue([mkOp(kind)]));
      assert.ok(r.success, `rescue rejected kind ${kind}: ${r.success ? "" : JSON.stringify(r.error.issues)}`);
    }
  });
  it("accepts directPurchase.create / delete in push and rescue", () => {
    for (const kind of ["directPurchase.create", "directPurchase.delete"]) {
      assert.ok(posSyncPushBody.safeParse(push([mkOp(kind)])).success);
      assert.ok(posSyncRescueBody.safeParse(rescue([mkOp(kind)])).success);
    }
  });
  it("still rejects malformed kinds", () => {
    for (const kind of ["", "1abc", "has space", "a-b", ".x"]) assert.ok(!posSyncPushBody.safeParse(push([mkOp(kind)])).success, kind);
  });
  it("rescue ops accept and keep a needs array, and cap it at 100", () => {
    const r = posSyncRescueBody.parse(rescue([mkOp("directPurchase.create", 2, { needs: [uuid(1)] })]));
    assert.deepEqual(r.ops[0].needs, [uuid(1)]);
    const many = Array.from({ length: 101 }, (_, i) => uuid(i + 10));
    assert.ok(!posSyncRescueBody.safeParse(rescue([mkOp("sale.create", 2, { needs: many })])).success);
  });
});
