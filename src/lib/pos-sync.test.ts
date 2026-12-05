import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { correctOccurredAt, offlineLimits, pullCursor, runOps, type OpOutcome, type RunDeps, type SyncOp } from "./pos-sync";

const op = (seq: number, kind = "sync.ping"): SyncOp => ({
  op_id: `00000000-0000-4000-8000-00000000000${seq}`,
  seq,
  kind,
  occurred_at: "2026-12-06T10:00:00.000Z",
  payload: { n: seq },
});

function deps(over: Partial<RunDeps> = {}): RunDeps & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    serverNow: new Date("2026-12-06T10:00:30.000Z"),
    deviceNow: "2026-12-06T10:00:30.000Z",
    handlers: {
      "sync.ping": async (_ctx, payload) => {
        log.push(`run:${(payload as { n: number }).n}`);
        return { status: "applied", result: { ok: true } };
      },
    },
    ctx: { storeId: "s", deviceId: "d", actorUserId: "u" },
    resolveStaff: async (id) => ({ staffId: id ?? null, staffRole: id ? "cashier" : null }),
    claim: async () => ({ state: "new" }),
    finish: async (o, outcome) => void log.push(`finish:${o.seq}:${outcome.status}`),
    release: async (o) => void log.push(`release:${o.seq}`),
    ...over,
  };
}

describe("pos-sync", () => {
  it("leaves a time alone when the till clock is right, and shifts it when the clock is wrong", () => {
    const server = new Date("2026-12-06T10:00:00.000Z");
    assert.equal(correctOccurredAt("2026-12-06T09:00:00.000Z", "2026-12-06T10:00:20.000Z", server), "2026-12-06T09:00:00.000Z");
    // Till is one day behind: a sale "an hour ago" on the till is an hour ago for real.
    assert.equal(correctOccurredAt("2026-12-05T09:00:00.000Z", "2026-12-05T10:00:00.000Z", server), "2026-12-06T09:00:00.000Z");
  });
  it("never records a time in the future or an unreadable time", () => {
    const server = new Date("2026-12-06T10:00:00.000Z");
    assert.equal(correctOccurredAt("2026-12-06T10:01:00.000Z", "2026-12-06T10:00:00.000Z", server), server.toISOString());
    assert.equal(correctOccurredAt("nonsense", "2026-12-06T10:00:00.000Z", server), server.toISOString());
    assert.equal(correctOccurredAt("2026-12-06T09:00:00.000Z", "nonsense", server), "2026-12-06T09:00:00.000Z");
  });
  it("starts the next pull a little before this one began", () => {
    assert.equal(pullCursor(new Date("2026-12-06T10:00:10.000Z")), "2026-12-06T10:00:05.000Z");
  });
  it("reads the offline limits, with safe defaults", () => {
    assert.deepEqual(offlineLimits({}), { warn_h: 12, block_h: 72 });
    assert.deepEqual(offlineLimits({ POS_OFFLINE_WARN_H: "6", POS_OFFLINE_BLOCK_H: "24" }), { warn_h: 6, block_h: 24 });
    assert.deepEqual(offlineLimits({ POS_OFFLINE_WARN_H: "80", POS_OFFLINE_BLOCK_H: "24" }), { warn_h: 12, block_h: 72 });
    assert.deepEqual(offlineLimits({ POS_OFFLINE_WARN_H: "abc" }), { warn_h: 12, block_h: 72 });
  });
  it("runs operations in sequence order and records each one", async () => {
    const d = deps();
    const res = await runOps([op(2), op(1)], d);
    assert.deepEqual(d.log, ["run:1", "finish:1:applied", "run:2", "finish:2:applied"]);
    assert.deepEqual(res.map((r) => [r.op_id.slice(-1), r.status, r.duplicate]), [["1", "applied", false], ["2", "applied", false]]);
  });
  it("answers an operation it already has without running it again", async () => {
    const stored: OpOutcome = { status: "applied", result: { ok: true } };
    const d = deps({ claim: async (o) => (o.seq === 1 ? { state: "done", outcome: stored } : { state: "new" }) });
    const res = await runOps([op(1), op(2)], d);
    assert.deepEqual(d.log, ["run:2", "finish:2:applied"]);
    assert.equal(res[0].duplicate, true);
    assert.equal(res[0].status, "applied");
  });
  it("rejects a kind it does not know, for good", async () => {
    const d = deps();
    const res = await runOps([op(1, "nope")], d);
    assert.equal(res[0].status, "rejected");
    assert.equal(res[0].code, "unknown_kind");
    assert.deepEqual(d.log, ["finish:1:rejected"]);
  });
  it("on a crash, forgets that operation and asks the till to retry it and everything after it", async () => {
    const d = deps();
    d.handlers["boom"] = async () => {
      throw new Error("db down");
    };
    const res = await runOps([op(1), op(2, "boom"), op(3)], d);
    assert.deepEqual(res.map((r) => r.status), ["applied", "retry", "retry"]);
    assert.deepEqual(d.log, ["run:1", "finish:1:applied", "release:2"]);
  });
  it("stops at an operation another request is still working on", async () => {
    const d = deps({ claim: async (o) => (o.seq === 1 ? { state: "busy" } : { state: "new" }) });
    const res = await runOps([op(1), op(2)], d);
    assert.deepEqual(res.map((r) => r.status), ["retry", "retry"]);
    assert.deepEqual(d.log, []);
  });
  it("keeps earlier results and retries the rest when claim throws", async () => {
    const d = deps({
      claim: async (o) => {
        if (o.seq === 2) throw new Error("db down");
        return { state: "new" };
      },
    });
    const res = await runOps([op(1), op(2), op(3)], d);
    assert.deepEqual(res.map((r) => [r.op_id.slice(-1), r.status]), [["1", "applied"], ["2", "retry"], ["3", "retry"]]);
    assert.ok(!d.log.includes("run:2"));
  });
  it("keeps earlier results, does not release, and retries the rest when finish throws", async () => {
    const d = deps({
      finish: async (o, outcome) => {
        if (o.seq === 2) throw new Error("db down");
        d.log.push(`finish:${o.seq}:${outcome.status}`);
      },
    });
    const res = await runOps([op(1), op(2), op(3)], d);
    assert.deepEqual(res.map((r) => [r.op_id.slice(-1), r.status]), [["1", "applied"], ["2", "retry"], ["3", "retry"]]);
    assert.ok(d.log.includes("run:2"));
    assert.ok(!d.log.some((l) => l.startsWith("release:")));
  });
  it("still retries the rest when release throws after a handler failure", async () => {
    const d = deps({
      handlers: { "sync.ping": async () => { throw new Error("boom"); } },
      release: async () => { throw new Error("db down"); },
    });
    const res = await runOps([op(1), op(2)], d);
    assert.deepEqual(res.map((r) => r.status), ["retry", "retry"]);
  });
  it("gives each operation the staff member who made it, not who is unlocked now", async () => {
    const seen: [string | null, string | null][] = [];
    const d = deps();
    d.handlers["who"] = async (ctx) => {
      seen.push([ctx.staffId, ctx.staffRole]);
      return { status: "applied" };
    };
    const claimed: (string | null)[] = [];
    d.claim = async (_op, _at, staffId) => {
      claimed.push(staffId);
      return { state: "new" };
    };
    await runOps([{ ...op(1, "who"), staff_id: "staff-a" }, { ...op(2, "who"), staff_id: null }], d);
    assert.deepEqual(seen, [["staff-a", "cashier"], [null, null]]);
    assert.deepEqual(claimed, ["staff-a", null]);
  });
});
