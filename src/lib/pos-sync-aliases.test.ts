import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapIdsThroughAliases, mapSaleProductIds } from "./pos-sync-aliases";

const A = "a0000000-0000-4000-8000-000000000001";
const B = "b0000000-0000-4000-8000-000000000002";
const C = "c0000000-0000-4000-8000-000000000003";
const PACK = "d0000000-0000-4000-8000-000000000004";

describe("pos-sync-aliases", () => {
  it("maps a sale's product lines and pack contents through the aliases, in ONE lookup of the distinct ids", async () => {
    const calls: string[][] = [];
    const lookup = async (ids: string[]) => {
      calls.push(ids);
      return new Map([[A, B]]);
    };
    const items = [
      { product_id: A, quantity: 1, price: 10, title: "x" },
      { product_id: A, quantity: 2, price: 10, title: "x" },
      { pack_id: PACK, quantity: 1, price: 5, name: "p", items: [{ product_id: A, quantity: 1, free_qty: 0, name: "" }, { product_id: C, quantity: 1, free_qty: 0, name: "" }] },
    ];
    const out = await mapSaleProductIds(items as any, lookup);
    assert.equal(calls.length, 1);
    assert.deepEqual([...calls[0]].sort(), [A, C].sort());
    assert.equal((out[0] as any).product_id, B);
    assert.equal((out[1] as any).product_id, B);
    assert.equal((out[2] as any).pack_id, PACK);
    assert.deepEqual((out[2] as any).items.map((i: any) => i.product_id), [B, C]);
    // the input is not mutated
    assert.equal((items[0] as any).product_id, A);
  });

  it("does not look anything up when there is nothing to map", async () => {
    let n = 0;
    const m = await mapIdsThroughAliases([], async () => {
      n++;
      return new Map();
    });
    assert.equal(n, 0);
    assert.equal(m.size, 0);
  });
});
