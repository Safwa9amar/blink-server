import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_HANDLER_ATTEMPTS, cleanNeeds, correctOccurredAt, dependencyOutcome, offlineLimits, pullCursor, runOps, type OpOutcome, type RunDeps, type SyncOp } from "./pos-sync";

const finished: OpOutcome[] = [];
const op = (seq: number, kind = "sync.ping", attempts?: number): SyncOp => ({
  op_id: `00000000-0000-4000-8000-00000000000${seq}`,
  seq,
  kind,
  occurred_at: "2026-12-06T10:00:00.000Z",
  payload: { n: seq },
  ...(attempts === undefined ? {} : { attempts }),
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
    finish: async (o, outcome) => {
      log.push(`finish:${o.seq}:${outcome.status}`);
      finished.push(outcome);
    },
    release: async (o) => void log.push(`release:${o.seq}`),
    statusOf: async () => ({}),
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

  describe("a poisoned operation", () => {
    const boom = (d: ReturnType<typeof deps>) => {
      d.handlers["boom"] = async () => {
        throw new Error("value out of range");
      };
    };
    it("is still retried below the attempts threshold", async () => {
      const d = deps();
      boom(d);
      const res = await runOps([op(1, "boom", MAX_HANDLER_ATTEMPTS - 1), op(2)], d);
      assert.deepEqual(res.map((r) => r.status), ["retry", "retry"]);
      assert.ok(d.log.includes("release:1"));
    });
    it("is recorded as rejected (handler_failed) from the threshold on, and the queue moves on", async () => {
      const d = deps();
      boom(d);
      finished.length = 0;
      const res = await runOps([op(1, "boom", MAX_HANDLER_ATTEMPTS), op(2)], d);
      assert.deepEqual(res.map((r) => r.status), ["rejected", "applied"]);
      assert.equal(res[0].code, "handler_failed");
      assert.equal(res[0].error, "value out of range");
      assert.ok(!d.log.some((l) => l.startsWith("release:")));
      assert.equal(finished[0].issues?.[0].kind, "operation_refused");
    });
  });

  describe("rejected operations reach the review list", () => {
    it("adds an operation_refused issue to an unknown kind", async () => {
      const d = deps();
      finished.length = 0;
      await runOps([op(1, "nope")], d);
      const issue = finished[0].issues![0];
      assert.equal(issue.kind, "operation_refused");
      assert.equal(issue.severity, "rejected");
      assert.deepEqual(issue.details, { op_kind: "nope", code: "unknown_kind", error: 'This server does not know "nope".', occurred_at: "2026-12-06T10:00:00.000Z" });
    });
    it("adds one to a handler rejection that has none, and keeps issues a handler already gave", async () => {
      const d = deps();
      d.handlers["no"] = async () => ({ status: "rejected", code: "pos_role_denied", error: "No." });
      d.handlers["own"] = async () => ({ status: "rejected", code: "x", error: "y", issues: [{ kind: "mine", severity: "rejected", details: {} }] });
      finished.length = 0;
      await runOps([op(1, "no"), op(2, "own")], d);
      assert.deepEqual(finished[0].issues!.map((i) => i.kind), ["operation_refused"]);
      assert.deepEqual(finished[1].issues!.map((i) => i.kind), ["mine"]);
    });
    it("stamps occurred_at on a handler's own operation_refused item", async () => {
      const d = deps();
      d.handlers["own"] = async () => ({ status: "rejected", code: "x", error: "y", issues: [{ kind: "operation_refused", severity: "rejected", details: { op_kind: "own", amount: 5 } }] });
      finished.length = 0;
      await runOps([op(1, "own")], d);
      assert.deepEqual(finished[0].issues![0].details, { op_kind: "own", amount: 5, occurred_at: "2026-12-06T10:00:00.000Z" });
    });
    it("does not add one to an applied operation", async () => {
      const d = deps();
      finished.length = 0;
      await runOps([op(1)], d);
      assert.equal(finished[0].issues, undefined);
    });
  });
});

describe("depends on", () => {
  it("refuses an operation whose prerequisite was refused, in the same group as the root", () => {
    const o = dependencyOutcome(
      { op_id: "b", seq: 2, kind: "po.create", occurred_at: "t", needs: ["a"] },
      { a: { status: "rejected", kind: "product.create", code: "barcode_taken", error: "x", group: "root-1" } }
    ) as OpOutcome;
    assert.equal(o.status, "rejected");
    assert.equal(o.code, "depends_on_rejected");
    assert.deepEqual((o.result as { group: string }).group, "root-1");
    assert.deepEqual(o.issues!.map((i) => [i.kind, i.severity, i.details.group, i.details.root_op_id, i.details.root_kind]), [["depends_on_rejected", "rejected", "root-1", "a", "product.create"]]);
  });
  it("a prerequisite refused for a dependency makes its own dependents share the group of the root", () => {
    const o = dependencyOutcome({ op_id: "c", seq: 3, kind: "po.receive", occurred_at: "t", needs: ["b"] }, { b: { status: "rejected", kind: "po.create", code: "depends_on_rejected", group: "root-1" } }) as OpOutcome;
    assert.equal((o.result as { group: string }).group, "root-1");
  });
  it("lets an operation through when every prerequisite was applied, and when it has none", () => {
    assert.equal(dependencyOutcome({ op_id: "b", seq: 2, kind: "k", occurred_at: "t", needs: ["a"] }, { a: { status: "applied", kind: "product.create" } }), null);
    assert.equal(dependencyOutcome({ op_id: "b", seq: 2, kind: "k", occurred_at: "t", needs: ["a"] }, { a: { status: "review", kind: "product.update" } }), null);
    assert.equal(dependencyOutcome({ op_id: "b", seq: 2, kind: "k", occurred_at: "t" }, {}), null);
  });
  it("a prerequisite that has not arrived yet: wait while attempts < 10, then refuse as missing", () => {
    const mk = (attempts?: number) => ({ op_id: "b", seq: 2, kind: "k", occurred_at: "t", needs: ["a"], ...(attempts === undefined ? {} : { attempts }) });
    assert.equal(dependencyOutcome(mk(), {}), "wait");
    assert.equal(dependencyOutcome(mk(9), {}), "wait");
    assert.equal((dependencyOutcome(mk(10), {}) as OpOutcome).code, "depends_on_missing");
  });
  it("ignores self-references and duplicates", () => {
    assert.equal(cleanNeeds({ op_id: "b", needs: ["b", "a", "a"] }).join(","), "a");
    assert.equal(dependencyOutcome({ op_id: "b", seq: 2, kind: "k", occurred_at: "t", needs: ["b"], attempts: 50 }, {}), null);
    assert.equal(dependencyOutcome({ op_id: "b", seq: 2, kind: "k", occurred_at: "t", needs: ["a", "a"] }, { a: { status: "applied", kind: "k" } }), null);
  });
  it("runOps never asks about a self-reference only", async () => {
    let asked = 0;
    const d = deps({ statusOf: async () => (asked++, {}) });
    const o = { ...op(1), needs: [op(1).op_id] };
    const res = await runOps([o], d);
    assert.equal(asked, 0);
    assert.equal(res[0].status, "applied");
  });
  it("waits while a prerequisite is still being processed by another request", () => {
    assert.equal(dependencyOutcome({ op_id: "b", seq: 2, kind: "k", occurred_at: "t", needs: ["a"] }, { a: { status: "processing", kind: "k" } }), "wait");
  });
  it("runOps records a dependent as refused without calling its handler", async () => {
    const d = deps();
    let called = 0;
    d.handlers["dep"] = async () => {
      called++;
      return { status: "applied" };
    };
    d.statusOf = async () => ({ a: { status: "rejected", kind: "product.create", code: "x", group: "a" } });
    const res = await runOps([{ ...op(1, "dep"), needs: ["a"] }], d);
    assert.equal(called, 0);
    assert.deepEqual([res[0].status, res[0].code], ["rejected", "depends_on_rejected"]);
    assert.ok(d.log.includes("finish:1:rejected"));
  });
  it("runOps asks again later (retry, claim released) while a prerequisite is in flight", async () => {
    const d = deps({ statusOf: async () => ({ a: { status: "processing", kind: "k" } }) });
    const res = await runOps([{ ...op(1), needs: ["a"] }, op(2)], d);
    assert.deepEqual(res.map((r) => r.status), ["retry", "retry"]);
    assert.ok(d.log.includes("release:1"));
  });
  it("runOps retries when the dependency lookup fails", async () => {
    const d = deps({ statusOf: async () => { throw new Error("db down"); } });
    const res = await runOps([{ ...op(1), needs: ["a"] }], d);
    assert.equal(res[0].status, "retry");
  });
  it("runOps runs an operation whose prerequisites were applied", async () => {
    const d = deps({ statusOf: async () => ({ a: { status: "applied", kind: "sync.ping" } }) });
    const res = await runOps([{ ...op(1), needs: ["a"] }], d);
    assert.equal(res[0].status, "applied");
  });
});
