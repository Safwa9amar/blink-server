import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOps, type ClaimResult, type OpOutcome, type RunDeps, type SyncOp } from "./pos-sync";

const SERVER = new Date("2026-12-10T12:00:00.000Z");
const op = (n: number, occurred = "2026-12-10T10:00:00.000Z"): SyncOp => ({ op_id: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`, seq: n, kind: "t.work", occurred_at: occurred, payload: { n } });

/** One "database" shared by every request, like pos_sync_ops. */
function world() {
  const store = new Map<string, OpOutcome | "processing">();
  const ran: string[] = [];
  const when = new Map<string, string>();
  const make = (deviceId: string, over: { deviceNow?: string; failOn?: number } = {}): RunDeps => ({
    serverNow: SERVER,
    deviceNow: over.deviceNow ?? SERVER.toISOString(),
    ctx: { storeId: "s", deviceId, actorUserId: "u" },
    handlers: {
      "t.work": async (ctx, payload) => {
        const n = (payload as { n: number }).n;
        await new Promise((r) => setTimeout(r, 1 + (n % 3)));
        if (over.failOn === n) throw new Error("database unreachable");
        ran.push(`${deviceId}:${n}`);
        when.set(`${deviceId}:${n}`, ctx.occurredAt);
        return { status: "applied", result: { n } };
      },
    },
    async claim(o): Promise<ClaimResult> {
      const hit = store.get(o.op_id);
      if (hit === undefined) {
        store.set(o.op_id, "processing");
        return { state: "new" };
      }
      return hit === "processing" ? { state: "busy" } : { state: "done", outcome: hit };
    },
    resolveStaff: async () => ({ staffId: null, staffRole: null }),
    statusOf: async () => ({}),
    async finish(o, outcome) {
      store.set(o.op_id, outcome);
    },
    async release(o) {
      if (store.get(o.op_id) === "processing") store.delete(o.op_id);
    },
  });
  return { make, ran, when, store };
}

describe("two tills pushing at the same time", () => {
  it("each till is applied in its own order, and neither waits for the other", async () => {
    const w = world();
    const a = [op(1), op(2), op(3)];
    const b = [op(11), op(12), op(13)];
    const [ra, rb] = await Promise.all([runOps(a, w.make("A")), runOps(b, w.make("B"))]);
    assert.deepEqual(ra.map((r) => r.status), ["applied", "applied", "applied"]);
    assert.deepEqual(rb.map((r) => r.status), ["applied", "applied", "applied"]);
    assert.deepEqual(w.ran.filter((x) => x.startsWith("A")), ["A:1", "A:2", "A:3"]);
    assert.deepEqual(w.ran.filter((x) => x.startsWith("B")), ["B:11", "B:12", "B:13"]);
  });

  it("a failure on one till (database hiccup) holds back only that till's later operations", async () => {
    const w = world();
    const [ra, rb] = await Promise.all([runOps([op(1), op(2), op(3)], w.make("A", { failOn: 2 })), runOps([op(11), op(12)], w.make("B"))]);
    assert.deepEqual(ra.map((r) => r.status), ["applied", "retry", "retry"]);
    assert.deepEqual(rb.map((r) => r.status), ["applied", "applied"]);
    assert.ok(!w.ran.includes("A:3"), "A's third operation must not run before its second");
  });
});

describe("a batch sent again (the tab was killed before the answer arrived)", () => {
  it("runs each handler once and answers 'duplicate' with the stored result", async () => {
    const w = world();
    const batch = [op(1), op(2), op(3)];
    const first = await runOps(batch, w.make("A"));
    const again = await runOps(batch, w.make("A"));
    assert.deepEqual(first.map((r) => r.duplicate), [false, false, false]);
    assert.deepEqual(again.map((r) => [r.status, r.duplicate]), [["applied", true], ["applied", true], ["applied", true]]);
    assert.equal(w.ran.length, 3);
  });

  it("two copies of the same batch arriving together do not run anything twice", async () => {
    const w = world();
    const batch = [op(1), op(2)];
    await Promise.all([runOps(batch, w.make("A")), runOps(batch, w.make("A"))]);
    const third = await runOps(batch, w.make("A"));
    assert.deepEqual(third.map((r) => r.duplicate), [true, true]);
    assert.deepEqual(w.ran.sort(), ["A:1", "A:2"]);
  });

  it("a rescue upload of operations the till already synced changes nothing", async () => {
    const w = world();
    await runOps([op(1), op(2)], w.make("A"));
    const rescue = await runOps([op(1), op(2), op(3)], w.make("A")); // the file also holds a third, never synced
    assert.deepEqual(rescue.map((r) => r.duplicate), [true, true, false]);
    assert.equal(w.ran.length, 3);
  });
});

describe("a till with a wrong clock", () => {
  it("a till three days behind still puts its sale two hours before 'now'", async () => {
    const w = world();
    const skew = 3 * 24 * 3_600_000;
    const tillNow = new Date(SERVER.getTime() - skew).toISOString();
    const tillSaid = new Date(SERVER.getTime() - skew - 2 * 3_600_000).toISOString();
    await runOps([op(1, tillSaid)], w.make("A", { deviceNow: tillNow }));
    assert.equal(w.when.get("A:1"), new Date(SERVER.getTime() - 2 * 3_600_000).toISOString());
  });

  it("a till two days ahead is pulled back, never into the future", async () => {
    const w = world();
    const tillNow = new Date(SERVER.getTime() + 2 * 86_400_000).toISOString();
    const tillSaid = new Date(SERVER.getTime() + 2 * 86_400_000 - 3_600_000).toISOString();
    await runOps([op(1, tillSaid)], w.make("A", { deviceNow: tillNow }));
    assert.equal(w.when.get("A:1"), new Date(SERVER.getTime() - 3_600_000).toISOString());
  });

  it("two tills with different clock errors both land on the right day", async () => {
    const w = world();
    const behind = new Date(SERVER.getTime() - 86_400_000).toISOString();
    await Promise.all([
      runOps([op(1, new Date(SERVER.getTime() - 86_400_000 - 1_800_000).toISOString())], w.make("A", { deviceNow: behind })),
      runOps([op(11, new Date(SERVER.getTime() - 1_800_000).toISOString())], w.make("B")),
    ]);
    assert.equal(w.when.get("A:1"), w.when.get("B:11"));
  });
});
