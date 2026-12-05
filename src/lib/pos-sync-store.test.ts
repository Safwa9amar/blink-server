import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { staffResolver } from "./pos-sync-store";

const session = { id: "sess", role: "manager" as const };

describe("staffResolver", () => {
  it("an absent staff_id is the unlocked session", async () => {
    const r = staffResolver("s", session, async () => assert.fail("no lookup"));
    assert.deepEqual(await r(undefined), { staffId: "sess", staffRole: "manager" });
    assert.deepEqual(await staffResolver("s", null, async () => assert.fail("no lookup"))(undefined), { staffId: null, staffRole: null });
  });
  it("in a rescue file an absent staff_id is nobody (cashier), never the uploading manager; explicit null stays the owner", async () => {
    const r = staffResolver("s", session, async () => assert.fail("no lookup"), { rescue: true });
    assert.deepEqual(await r(undefined), { staffId: null, staffRole: "cashier" });
    assert.deepEqual(await r(null), { staffId: null, staffRole: null });
  });
  it("an explicit null is the owner", async () => {
    assert.deepEqual(await staffResolver("s", session, async () => assert.fail("no lookup"))(null), { staffId: null, staffRole: null });
  });
  it("a known staff member keeps their own role, looked up once", async () => {
    let calls = 0;
    const r = staffResolver("s", session, async (id) => {
      calls++;
      return { id, role: "cashier" };
    });
    assert.deepEqual(await r("a"), { staffId: "a", staffRole: "cashier" });
    await r("a");
    assert.equal(calls, 1);
  });
  it("an unknown staff id (deleted or foreign) never becomes the owner: lowest selling role", async () => {
    const r = staffResolver("s", session, async () => null);
    assert.deepEqual(await r("gone"), { staffId: null, staffRole: "cashier" });
  });
  it("a failed lookup throws, so the till retries", async () => {
    const r = staffResolver("s", session, async () => {
      throw new Error("db down");
    });
    await assert.rejects(() => r("a"), /db down/);
  });
});
