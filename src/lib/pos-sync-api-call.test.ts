import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOps, type OpContext, type OpOutcome, type RunDeps, type SyncOp } from "./pos-sync";
import { API_CALL_ALLOWLIST, API_CALL_HANDLER, MAX_RESULT_CHARS, mapResponse, matchAllowlist, trimResult } from "./pos-sync-api-call";
import { SYNC_HANDLERS } from "./pos-sync-handlers";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
type Call = { method: string; path: string; body?: unknown };

function ctx(over: Partial<OpContext> & { replies?: { status: number; body: unknown }[]; known?: Record<string, { status: string; result?: unknown }> } = {}) {
  const calls: Call[] = [];
  const replies = over.replies ?? [{ status: 200, body: { ok: true } }];
  const c: OpContext = {
    storeId: "s",
    deviceId: "d",
    staffId: null,
    staffRole: null,
    actorUserId: "u",
    opId: "99999999-9999-4999-8999-999999999999",
    occurredAt: "2026-12-06T10:00:00.000Z",
    callApi: async (req) => {
      calls.push(req);
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      return r;
    },
    opResults: async (ids) => Object.fromEntries(ids.filter((i) => over.known?.[i]).map((i) => [i, over.known![i]])),
    ...over,
  };
  return { c, calls };
}
const run = (payload: unknown, o: Parameters<typeof ctx>[0] = {}) => {
  const { c, calls } = ctx(o);
  return API_CALL_HANDLER(c, payload).then((out) => ({ out, calls }));
};

describe("api.call allowlist", () => {
  it("allows the listed calls, with ids in the pattern's slots", () => {
    for (const [m, p] of [
      ["POST", "/pos/repairs"],
      ["PATCH", `/pos/repairs/${U1}`],
      ["POST", `/pos/repairs/${U1}/status`],
      ["DELETE", `/pos/repairs/parts/${U1}`],
      ["POST", `/pos/repairs/purchases/items/${U1}/assign`],
      ["PUT", "/pos/settings"],
      ["PUT", "/pos/settings/offline"],
      ["DELETE", `/pos/reports/history/${U1}`],
      ["POST", "/pos/zakat/payments"],
    ] as const) assert.ok(matchAllowlist(m, p), `${m} ${p}`);
  });
  it("every rule matches its own example and has a reason", () => {
    for (const r of API_CALL_ALLOWLIST) {
      assert.ok(r.why);
      assert.ok(matchAllowlist(r.method, r.pattern.replace(/:[a-zA-Z]+/g, U1)), r.pattern);
    }
  });
  it("denies every forbidden family", () => {
    const denied = [
      ["POST", "/pos/auth/send-otp"], ["POST", "/pos/auth/refresh"], ["POST", "/pos/auth/logout"], ["POST", "/pos/auth/switch-store"],
      ["POST", "/pos/staff/unlock"], ["POST", "/pos/staff"], ["PATCH", `/pos/staff/${U1}`], ["DELETE", `/pos/staff/${U1}`],
      ["POST", "/pos/sync/push"], ["POST", "/pos/sync/rescue"], ["PATCH", `/pos/sync/devices/${U1}`], ["POST", `/pos/sync/issues/${U1}/resolve`],
      ["POST", "/pos/flexy/topups"], ["POST", "/pos/flexy/vouchers"], ["POST", `/pos/flexy/orders/${U1}/reveal`],
      ["POST", "/pos/invoice-scans"], ["POST", `/pos/invoice-scans/${U1}/save`], ["POST", "/pos/reports/ai"], ["POST", "/pos/repairs/purchases/scan"],
      ["POST", "/pos/backup/restore"], ["POST", "/pos/backup/restore/preview"],
      ["POST", "/pos/sales"], ["POST", `/pos/sales/${U1}/cancel`],
      ["POST", "/pos/customers"], ["PATCH", `/pos/customers/${U1}`], ["POST", `/pos/customers/${U1}/payments`], ["POST", `/pos/customers/${U1}/remind`], ["POST", `/pos/customers/${U1}/write-off`],
      ["POST", "/pos/finance/expenses"], ["POST", "/pos/finance/income"], ["POST", "/pos/finance/expense-categories"],
      ["POST", "/pos/catalog/products"], ["POST", `/pos/catalog/products/${U1}/stock/adjust`], ["POST", "/pos/catalog/categories"], ["POST", "/pos/catalog/image-from-url"],
      ["POST", "/pos/suppliers"], ["POST", `/pos/suppliers/${U1}/payments`], ["POST", "/pos/suppliers/purchase-orders"], ["POST", "/pos/suppliers/direct-purchases"],
      ["POST", "/blink-cash/pay"], ["POST", "/auth/login"], ["DELETE", "/auth/account"],
      ["GET", "/pos/repairs"], ["POST", "/pos/unknown"], ["POST", "/pos/repairs/a/b/c/d"],
    ] as const;
    for (const [m, p] of denied) assert.equal(matchAllowlist(m, p), null, `${m} ${p}`);
  });
  it("denies path tricks", () => {
    for (const p of [
      "/pos/repairs/../sync/push", "/pos/repairs/./status", "/pos/repairs?x=1", "/pos/repairs#x", `/pos/repairs/${U1}/status?force=1`,
      "/pos/repairs%2F..%2Fsync%2Fpush", `/pos/repairs/${U1}%2Fstatus`, "/pos/repairs/%2e%2e/sync/push", "/pos//repairs", "/pos/repairs//status",
      "/pos/repairs/", "/POS/repairs", "/pos/Repairs", "/pos/REPAIRS", "pos/repairs", "/pos/repairs\\..\\sync", " /pos/repairs", "/pos/repairs ", "/pos/repairs\n", `/pos/repairs/${"a".repeat(65)}`,
      "http://x/pos/repairs", "//pos/repairs", "/pos/settings/offline/",
    ]) assert.equal(matchAllowlist("POST", p) ?? matchAllowlist("PUT", p), null, p);
    assert.equal(matchAllowlist("post", "/pos/repairs"), null);
    assert.equal(matchAllowlist("GET", "/pos/settings"), null);
    assert.equal(matchAllowlist("POST", 5), null);
  });
  it("rejects with api_call_not_allowed and never dispatches", async () => {
    const { out, calls } = await run({ method: "POST", path: "/pos/sync/push", body: {} });
    assert.equal(out.status, "rejected");
    assert.equal(out.code, "api_call_not_allowed");
    assert.equal(calls.length, 0);
  });
  it("rejects a malformed payload", async () => {
    assert.equal((await run(null)).out.code, "invalid_payload");
    assert.equal((await run({ method: "POST" })).out.code, "invalid_payload");
  });
  it("refuses an author whose role the rule does not allow (cashier on repairs), lets the owner and listed roles through", async () => {
    const p = { method: "POST", path: "/pos/repairs", body: {} };
    const denied = await run(p, { staffRole: "cashier" });
    assert.equal(denied.out.code, "pos_role_denied");
    assert.equal(denied.calls.length, 0);
    assert.equal((await run(p, { staffRole: "repair" })).out.status, "applied");
    assert.equal((await run(p, { staffRole: null })).out.status, "applied");
    assert.equal((await run({ method: "PUT", path: "/pos/settings/offline", body: {} }, { staffRole: "repair" })).out.code, "pos_role_denied");
  });
});

describe("api.call outcome mapping", () => {
  const out = (status: number, body: unknown) => mapResponse(status, body);
  it("2xx -> applied with the response as result", () => {
    assert.deepEqual(out(200, { id: "x" }), { status: "applied", result: { id: "x" } });
    assert.deepEqual(out(201, { ticket: { id: "t" } }), { status: "applied", result: { ticket: { id: "t" } } });
  });
  it("4xx -> rejected with the response's code and error", () => {
    assert.deepEqual(out(400, { error: "Bad date", code: "bad_date" }), { status: "rejected", code: "bad_date", error: "Bad date" });
    assert.deepEqual(out(403, { error: "Access denied", code: "pos_role_denied" }), { status: "rejected", code: "pos_role_denied", error: "Access denied" });
    assert.deepEqual(out(404, { error: "Not found" }), { status: "rejected", code: "http_404", error: "Not found" });
    assert.deepEqual(out(409, { message: "Conflict" }), { status: "rejected", code: "http_409", error: "Conflict" });
    assert.equal(out(422, null).error, "The server answered 422.");
  });
  it("401, 408, 429, 5xx are transient (thrown)", () => {
    for (const s of [401, 408, 429, 500, 502, 503]) assert.throws(() => out(s, { error: "x" }), /transient/);
  });
  it("a thrown dispatcher error stays thrown (transient) through the handler", async () => {
    const { c } = ctx();
    c.callApi = async () => {
      throw new Error("boom");
    };
    await assert.rejects(API_CALL_HANDLER(c, { method: "POST", path: "/pos/repairs" }), /boom/);
  });
  it("handler maps statuses end to end", async () => {
    const p = { method: "POST", path: "/pos/repairs", body: { a: 1 } };
    assert.equal((await run(p, { replies: [{ status: 201, body: { job_id: "j" } }] })).out.status, "applied");
    assert.equal((await run(p, { replies: [{ status: 404, body: { error: "gone" } }] })).out.code, "http_404");
    await assert.rejects(run(p, { replies: [{ status: 500, body: {} }] }));
    await assert.rejects(run(p, { replies: [{ status: 429, body: {} }] }));
    await assert.rejects(run(p, { replies: [{ status: 401, body: { code: "token_expired" } }] }));
  });
  it("sends method, path and body unchanged", async () => {
    const { calls } = await run({ method: "PATCH", path: `/pos/repairs/${U1}`, body: { x: [1, { y: "z" }] } });
    assert.deepEqual(calls, [{ method: "PATCH", path: `/pos/repairs/${U1}`, body: { x: [1, { y: "z" }] } }]);
  });
  it("trims a big result to top-level scalars and id", () => {
    const big = { id: "i", name: "n", count: 3, flag: false, nothing: null, rows: Array.from({ length: 5000 }, (_, k) => ({ k, pad: "x".repeat(20) })), nested: { id: "no" } };
    const t = trimResult(big) as Record<string, unknown>;
    assert.equal(t.id, "i");
    assert.equal(t.name, "n");
    assert.equal(t.count, 3);
    assert.equal(t.truncated, true);
    assert.equal("rows" in t, false);
    assert.equal("nested" in t, false);
    assert.ok(JSON.stringify(t).length < MAX_RESULT_CHARS);
    assert.deepEqual(trimResult({ small: 1 }), { small: 1 });
    assert.deepEqual(trimResult(Array.from({ length: 5000 }, () => "xxxxxxxxxx")), { truncated: true });
  });
});

describe("api.call placeholders", () => {
  const known = { [U1]: { status: "applied", result: { job_id: "job-1", ticket: { id: "t-9", n: 4 }, ok: true, obj: { a: 1 } } } };
  it("substitutes in the path and deep in the body", async () => {
    const { out, calls } = await run(
      { method: "POST", path: "/pos/repairs/{{op:" + U1 + ":job_id}}/events", body: { note: "see {{op:" + U1 + ":ticket.id}}!", list: [{ ref: "{{op:" + U1 + ":job_id}}" }], n: "{{op:" + U1 + ":ticket.n}}", keep: 5 } },
      { known }
    );
    assert.equal(out.status, "applied");
    assert.deepEqual(calls[0], { method: "POST", path: "/pos/repairs/job-1/events", body: { note: "see t-9!", list: [{ ref: "job-1" }], n: 4, keep: 5 } });
  });
  it("dependency_failed when the op is missing, rejected, in review, or the field is missing / not a scalar", async () => {
    const p = (f: string, id = U1) => ({ method: "POST", path: "/pos/repairs", body: { r: `{{op:${id}:${f}}}` } });
    for (const [label, payload, k] of [
      ["missing", p("job_id", U2), known],
      ["rejected", p("job_id"), { [U1]: { status: "rejected", result: {} } }],
      ["review", p("job_id"), { [U1]: { status: "review", result: { job_id: "x" } } }],
      ["no field", p("nope"), known],
      ["object", p("obj"), known],
    ] as const) {
      const { out, calls } = await run(payload, { known: k });
      assert.equal(out.status, "rejected", label);
      assert.equal(out.code, "dependency_failed", label);
      assert.ok(out.error, label);
      assert.equal(calls.length, 0, label);
    }
  });
  it("rejects its own result, an unsafe path value, and a poisoned prototype field", async () => {
    const own = "99999999-9999-4999-8999-999999999999";
    assert.equal((await run({ method: "POST", path: "/pos/repairs", body: { r: `{{op:${own}:id}}` } })).out.code, "dependency_failed");
    const bad = { [U1]: { status: "applied", result: { id: "../../sync/push" } } };
    assert.equal((await run({ method: "POST", path: `/pos/repairs/{{op:${U1}:id}}/status`, body: {} }, { known: bad })).out.code, "dependency_failed");
    assert.equal((await run({ method: "POST", path: "/pos/repairs", body: { r: `{{op:${U1}:constructor}}` } }, { known })).out.code, "dependency_failed");
  });
  it("a placeholder cannot turn a denied path into a call", async () => {
    const k = { [U1]: { status: "applied", result: { id: "sync" } } };
    const { out, calls } = await run({ method: "POST", path: `/pos/{{op:${U1}:id}}/push`, body: {} }, { known: k });
    assert.equal(out.code, "api_call_not_allowed");
    assert.equal(calls.length, 0);
  });
  it("a still-processing referenced op is transient", async () => {
    await assert.rejects(run({ method: "POST", path: "/pos/repairs", body: { r: `{{op:${U1}:id}}` } }, { known: { [U1]: { status: "processing" } } }), /processed/);
  });
});

describe("api.call through runOps", () => {
  it("is registered as a sync kind", () => assert.equal(typeof SYNC_HANDLERS["api.call"], "function"));
  it("a duplicate push returns the stored outcome and dispatches nothing", async () => {
    let dispatched = 0;
    const stored: OpOutcome = { status: "applied", result: { id: "r1" } };
    const o: SyncOp = { op_id: U1, seq: 1, kind: "api.call", occurred_at: "2026-12-06T10:00:00.000Z", payload: { method: "POST", path: "/pos/repairs", body: {} } };
    const deps = (claimState: "new" | "done"): RunDeps => ({
      handlers: SYNC_HANDLERS,
      ctx: { storeId: "s", deviceId: "d", actorUserId: "u", callApi: async () => (dispatched++, { status: 201, body: { id: "r1" } }), opResults: async () => ({}) },
      serverNow: new Date("2026-12-06T10:00:30.000Z"),
      deviceNow: "2026-12-06T10:00:30.000Z",
      resolveStaff: async () => ({ staffId: null, staffRole: null }),
      claim: async () => (claimState === "new" ? { state: "new" } : { state: "done", outcome: stored }),
      finish: async () => {},
      release: async () => {},
      statusOf: async () => ({}),
    });
    const first = await runOps([o], deps("new"));
    assert.equal(first[0].status, "applied");
    assert.equal(dispatched, 1);
    const again = await runOps([o], deps("done"));
    assert.equal(again[0].duplicate, true);
    assert.deepEqual(again[0].result, { id: "r1" });
    assert.equal(dispatched, 1);
  });
  it("a transient answer makes the batch retry, recording nothing", async () => {
    const o: SyncOp = { op_id: U1, seq: 1, kind: "api.call", occurred_at: "2026-12-06T10:00:00.000Z", payload: { method: "POST", path: "/pos/repairs", body: {} } };
    let finished = 0;
    const res = await runOps([o], {
      handlers: SYNC_HANDLERS,
      ctx: { storeId: "s", deviceId: "d", actorUserId: "u", callApi: async () => ({ status: 503, body: {} }) },
      serverNow: new Date("2026-12-06T10:00:30.000Z"),
      deviceNow: "2026-12-06T10:00:30.000Z",
      resolveStaff: async () => ({ staffId: null, staffRole: null }),
      claim: async () => ({ state: "new" }),
      finish: async () => void finished++,
      release: async () => {},
      statusOf: async () => ({}),
    });
    assert.equal(res[0].status, "retry");
    assert.equal(finished, 0);
  });
});
