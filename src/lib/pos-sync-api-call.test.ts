import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runOps, SessionEndedError, TransientDeferral, type OpContext, type OpOutcome, type RunDeps, type SyncOp } from "./pos-sync";
import { API_CALL_ALLOWLIST, API_CALL_HANDLER, MAX_RESULT_CHARS, mapResponse, matchAllowlist, trimResult } from "./pos-sync-api-call";
import { createOnce, idempotencyKey } from "./pos-idempotency";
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
      ["POST", "/pos/cash/sessions"],
      ["POST", `/pos/cash/sessions/${U1}/close`],
      ["POST", "/pos/cash/movements"],
    ] as const) assert.ok(matchAllowlist(m, p), `${m} ${p}`);
  });
  it("the cash drawer writes are for owner, manager and cashier, never repair; its reads are not replayable", () => {
    for (const p of ["/pos/cash/sessions", `/pos/cash/sessions/${U1}/close`, "/pos/cash/movements"]) {
      const r = matchAllowlist("POST", p)!;
      assert.deepEqual([...r.roles], ["manager", "cashier"]);
    }
    assert.equal(matchAllowlist("GET", "/pos/cash/sessions"), null);
    assert.equal(matchAllowlist("DELETE", `/pos/cash/sessions/${U1}`), null);
    assert.equal(matchAllowlist("POST", "/pos/cash/sessions/current"), null);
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
  it("401, 423, 429 are deferred (TransientDeferral); 408 and 5xx are transient (thrown, counted)", () => {
    for (const s of [401, 423, 429]) assert.throws(() => out(s, { error: "x" }), TransientDeferral);
    for (const s of [408, 500, 502, 503]) assert.throws(() => out(s, { error: "x" }), (e: unknown) => e instanceof Error && !(e instanceof TransientDeferral) && /transient/.test(e.message));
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
    assert.deepEqual(calls, [{ method: "PATCH", path: `/pos/repairs/${U1}`, body: { x: [1, { y: "z" }] }, idempotencyKey: "99999999-9999-4999-8999-999999999999", author: { staffId: null, role: null } }]);
  });
  it("trims a big result to top-level scalars and id", () => {
    const big = { id: "i", name: "n", count: 3, flag: false, nothing: null, rows: Array.from({ length: 5000 }, (_, k) => ({ k, pad: "x".repeat(20) })), nested: { id: "no" } };
    const t = trimResult(big) as Record<string, unknown>;
    assert.equal(t.id, "i");
    assert.equal(t.name, "n");
    assert.equal(t.count, 3);
    assert.equal(t.truncated, true);
    assert.equal("rows" in t, false);
    assert.deepEqual(t.nested, { id: "no" });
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
    assert.deepEqual({ ...calls[0], idempotencyKey: undefined, author: undefined }, { method: "POST", path: "/pos/repairs/job-1/events", body: { note: "see t-9!", list: [{ ref: "job-1" }], n: 4, keep: 5 }, idempotencyKey: undefined, author: undefined });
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

describe("api.call non-/pos allowlist entries", () => {
  const NOTIF = `/notifications/${U1}/read`;
  const GOAL = `/merchant/stores/${U1}`;
  const SUG = `/merchant/suggestions/${U1}`;
  it("allows exactly the four listed calls", () => {
    for (const [m, p] of [["PATCH", "/notifications/read-all"], ["PATCH", NOTIF], ["PATCH", SUG], ["PATCH", GOAL]] as const) assert.ok(matchAllowlist(m, p), `${m} ${p}`);
    for (const r of API_CALL_ALLOWLIST) assert.ok(matchAllowlist(r.method, r.pattern.replace(/:[a-zA-Z]+/g, U1)), r.pattern);
  });
  it("refuses other methods, other paths and other merchant / notification routes", () => {
    for (const [m, p] of [
      ["GET", "/notifications/read-all"], ["POST", "/notifications/read-all"], ["DELETE", `/notifications/${U1}`], ["PATCH", `/notifications/${U1}`], ["POST", "/notifications/devices"],
      ["DELETE", "/notifications/devices"], ["POST", `/notifications/${U1}/restore`], ["GET", GOAL], ["PUT", GOAL], ["DELETE", GOAL], ["POST", "/merchant/stores"],
      ["PATCH", `/merchant/stores/${U1}/categories`], ["POST", `/merchant/stores/${U1}/resubmit`], ["PATCH", `/merchant/products/${U1}`], ["DELETE", `/merchant/products/${U1}`],
      ["POST", "/merchant/strategy/chat"], ["POST", "/merchant/dues/pay"], ["POST", "/merchant/orders/x/action"], ["PATCH", "/merchant/stores"], ["PATCH", "/merchant/suggestions"],
      ["PATCH", "/auth/profile"], ["POST", "/payments/x/cancel"], ["POST", "/blink-cash/settings"],
    ] as const) assert.equal(matchAllowlist(m, p), null, `${m} ${p}`);
  });
  it("denies path tricks on the non-/pos entries", () => {
    for (const p of [
      `/notifications/${U1}/read?x=1`, `/notifications/${U1}/read#x`, "/notifications/read-all?all=1", "/notifications/read-all/", "/notifications//read-all", `/notifications/${U1}//read`,
      "/notifications/../merchant/dues/pay", "/notifications/./read-all", `/notifications/%2e%2e/read`, `/notifications/${U1}%2Fread`, `/notifications${"%2F"}read-all`,
      "/Notifications/read-all", "/NOTIFICATIONS/read-all", "/notifications/Read-all", `/notifications/${U1}/READ`, `/merchant/stores/${U1}/`, `/merchant/stores/${U1}?weekly_goal=1`,
      `/merchant/stores/../orders/${U1}`, `/merchant/stores/${U1}/../x`, `/Merchant/stores/${U1}`, `/merchant/Stores/${U1}`, `/merchant/suggestions/${U1}\\x`, `/merchant/suggestions/${"a".repeat(65)}`,
      `/merchant/suggestions/${U1} `, ` /merchant/suggestions/${U1}`, `/merchant/suggestions/${U1}\\n`, "merchant/suggestions/x", "//merchant/suggestions/x", `http://x/merchant/suggestions/${U1}`,
      `/merchant/stores/${"a".repeat(300)}`,
    ]) assert.equal(matchAllowlist("PATCH", p), null, p);
  });
  it("weekly goal: only { weekly_goal: number >= 0 }, nothing else on the store route", async () => {
    const ok = (body: unknown) => run({ method: "PATCH", path: GOAL, body });
    assert.equal((await ok({ weekly_goal: 50000 })).out.status, "applied");
    assert.equal((await ok({ weekly_goal: 0 })).out.status, "applied");
    for (const body of [undefined, {}, { weekly_goal: -1 }, { weekly_goal: "5" }, { weekly_goal: null }, { weekly_goal: 1e15 }, { weekly_goal: 5, name: "x" }, { weekly_goal: 5, is_open: false }, { name: "x" }, [5], { status: "active" }, { weekly_goal: Number.NaN }]) {
      const r = await ok(body);
      assert.equal(r.out.code, "api_call_not_allowed", JSON.stringify(body));
      assert.equal(r.calls.length, 0);
    }
  });
  it("suggestion status: only { status: new|applied|dismissed }; notifications carry no body", async () => {
    const sug = (body: unknown) => run({ method: "PATCH", path: SUG, body });
    for (const status of ["new", "applied", "dismissed"]) assert.equal((await sug({ status })).out.status, "applied");
    for (const body of [undefined, {}, { status: "deleted" }, { status: "applied", merchant_id: "x" }, { status: 1 }]) assert.equal((await sug(body)).out.code, "api_call_not_allowed");
    assert.equal((await run({ method: "PATCH", path: "/notifications/read-all" })).out.status, "applied");
    assert.equal((await run({ method: "PATCH", path: NOTIF, body: {} })).out.status, "applied");
    assert.equal((await run({ method: "PATCH", path: NOTIF, body: { is_unread: true } })).out.code, "api_call_not_allowed");
  });
  it("author role: manager and owner only (cashier and repair are refused before any dispatch)", async () => {
    for (const [p, body] of [[GOAL, { weekly_goal: 1 }], [SUG, { status: "applied" }], ["/notifications/read-all", undefined], [NOTIF, undefined]] as const) {
      for (const role of ["cashier", "repair"] as const) {
        const r = await run({ method: "PATCH", path: p, body }, { staffRole: role });
        assert.equal(r.out.code, "pos_role_denied");
        assert.equal(r.calls.length, 0);
      }
      assert.equal((await run({ method: "PATCH", path: p, body }, { staffRole: "manager" })).out.status, "applied");
      assert.equal((await run({ method: "PATCH", path: p, body }, { staffRole: null })).out.status, "applied");
    }
  });
  it("a placeholder cannot redirect a non-/pos call to another route", async () => {
    const k = { [U1]: { status: "applied", result: { id: "orders" } } };
    const r = await run({ method: "PATCH", path: `/merchant/{{op:${U1}:id}}/${U1}`, body: { status: "applied" } }, { known: k });
    assert.equal(r.out.code, "api_call_not_allowed");
    assert.equal(r.calls.length, 0);
  });
});

describe("api.call dead session", () => {
  it("401 session_ended throws SessionEndedError; other 401s stay a plain transient error", () => {
    assert.throws(() => mapResponse(401, { error: "POS session ended", code: "session_ended" }), SessionEndedError);
    for (const code of ["token_expired", "stale_token", undefined]) assert.throws(() => mapResponse(401, { error: "x", code }), (e: unknown) => e instanceof TransientDeferral);
    assert.throws(() => mapResponse(423, { code: "till_locked" }), TransientDeferral);
  });
  it("runOps releases the claim and re-throws it (the push then answers 401 session_ended), recording nothing", async () => {
    const o: SyncOp = { op_id: U1, seq: 1, kind: "api.call", occurred_at: "2026-12-06T10:00:00.000Z", payload: { method: "POST", path: "/pos/repairs", body: {} } };
    let finished = 0;
    let released = 0;
    await assert.rejects(
      runOps([o], {
        handlers: SYNC_HANDLERS,
        ctx: { storeId: "s", deviceId: "d", actorUserId: "u", callApi: async () => ({ status: 401, body: { code: "session_ended" } }) },
        serverNow: new Date("2026-12-06T10:00:30.000Z"),
        deviceNow: "2026-12-06T10:00:30.000Z",
        resolveStaff: async () => ({ staffId: null, staffRole: null }),
        claim: async () => ({ state: "new" }),
        finish: async () => void finished++,
        release: async () => void released++,
        statusOf: async () => ({}),
      }),
      SessionEndedError
    );
    assert.equal(finished, 0);
    assert.equal(released, 1);
  });
});

describe("api.call trimmed results keep ids", () => {
  const pad = Array.from({ length: 5000 }, (_, k) => ({ k, pad: "x".repeat(20) }));
  it("keeps *_id / *id fields and one level of { id } of top-level objects", () => {
    const t = trimResult({ job_id: "j", jobId: "J", purchase_id: "p", ticket: { id: "t-1", rows: pad, name: "n" }, supplier: { id: 7 }, part_ids: ["a", "b"], rows: pad, word: "w", notid: "z", deep: { inner: { id: "no" } }, noId: { name: "x" } }) as Record<string, any>;
    assert.equal(t.truncated, true);
    assert.equal(t.job_id, "j");
    assert.equal(t.jobId, "J");
    assert.equal(t.purchase_id, "p");
    assert.deepEqual(t.ticket, { id: "t-1" });
    assert.deepEqual(t.supplier, { id: 7 });
    assert.deepEqual(t.part_ids, ["a", "b"]);
    assert.equal(t.word, "w");
    assert.equal(t.notid, "z");
    assert.equal("rows" in t, false);
    assert.equal("deep" in t, false);
    assert.deepEqual(t.noId, { name: "x" }); // a small field NAMED *id is kept whole
    assert.ok(JSON.stringify(t).length < MAX_RESULT_CHARS);
  });
  it("drops an oversized *_ids array and a non-scalar id", () => {
    const t = trimResult({ job_ids: Array.from({ length: 500 }, (_, k) => `id-${k}-xxxxxxxxxxxx`), weird: { id: { a: 1 } }, rows: pad }) as Record<string, unknown>;
    assert.equal("job_ids" in t, false);
    assert.equal("weird" in t, false);
  });
  it("a trimmed ticket.id still feeds a later placeholder", async () => {
    const stored = trimResult({ job_id: "j-1", ticket: { id: "t-9", rows: pad }, rows: pad });
    const { calls } = await run({ method: "POST", path: `/pos/repairs/{{op:${U1}:ticket.id}}/events`, body: { n: `{{op:${U1}:job_id}}` } }, { known: { [U1]: { status: "applied", result: stored } } });
    assert.equal(calls[0].path, "/pos/repairs/t-9/events");
    assert.deepEqual(calls[0].body, { n: "j-1" });
  });
});

describe("api.call idempotency", () => {
  it("every dispatch carries the op id as idempotency key", async () => {
    const { calls } = await run({ method: "POST", path: "/pos/zakat/payments", body: { amount: 5 } });
    assert.equal((calls[0] as any).idempotencyKey, "99999999-9999-4999-8999-999999999999");
  });
  it("a replayed cash call is dispatched like any other: once per op, with the op id as key", async () => {
    const body = { id: U1, device_id: null, opened_at: "2026-12-13T08:00:00.000Z", opening_float: 5000 };
    const { out, calls } = await run({ method: "POST", path: "/pos/cash/sessions", body });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, body);
    assert.equal((calls[0] as any).idempotencyKey, "99999999-9999-4999-8999-999999999999");
    assert.ok(out);
  });
  it("idempotencyKey accepts only a uuid", () => {
    assert.equal(idempotencyKey(U1.toUpperCase()), U1);
    for (const v of [undefined, null, "", "x", "1", `${U1}; drop`, "../" + U1]) assert.equal(idempotencyKey(v as any), null);
  });
  // A fake table keyed by id; each row remembers its store.
  const table = (rows: Map<string, { store_id: string; n: number }>, store: string, key: string | null) => ({
    key,
    exists: async (id: string) => (rows.has(id) ? (rows.get(id)!.store_id === store ? ("mine" as const) : ("other" as const)) : null),
    load: async (id: string) => (rows.get(id)?.store_id === store ? rows.get(id)! : null),
    insert: async (id: string | undefined) => {
      const rid = id ?? `gen-${rows.size}`;
      if (rows.has(rid)) return { data: null, error: { message: "duplicate key", code: "23505" } };
      const row = { store_id: store, n: rows.size };
      rows.set(rid, row);
      return { data: row, error: null };
    },
  });
  it("the same key creates once and replays the same row (a stuck op dispatched twice)", async () => {
    const rows = new Map<string, { store_id: string; n: number }>();
    const a = await createOnce(table(rows, "s1", U1));
    const b = await createOnce(table(rows, "s1", U1));
    assert.equal(a.kind, "created");
    assert.equal(b.kind, "replayed");
    assert.equal(rows.size, 1);
    assert.deepEqual((a as any).data, (b as any).data);
  });
  it("different keys create different rows; no key behaves as before (always creates)", async () => {
    const rows = new Map<string, { store_id: string; n: number }>();
    await createOnce(table(rows, "s1", U1));
    await createOnce(table(rows, "s1", U2));
    await createOnce(table(rows, "s1", null));
    await createOnce(table(rows, "s1", null));
    assert.equal(rows.size, 4);
  });
  it("a key that names another store's row is a conflict, never read or overwritten", async () => {
    const rows = new Map<string, { store_id: string; n: number }>([[U1, { store_id: "other", n: 9 }]]);
    const r = await createOnce(table(rows, "s1", U1));
    assert.equal(r.kind, "conflict");
    assert.equal(rows.get(U1)!.store_id, "other");
  });
  it("losing a race on the primary key returns the winner's row", async () => {
    const rows = new Map<string, { store_id: string; n: number }>();
    const t = table(rows, "s1", U1);
    const racing = { ...t, exists: async () => null as null, insert: async (id: string | undefined) => (rows.set(id!, { store_id: "s1", n: 0 }), { data: null, error: { message: "dup", code: "23505" } }) };
    const r = await createOnce(racing);
    assert.equal(r.kind, "replayed");
    assert.equal(rows.size, 1);
  });
  it("other insert errors surface unchanged", async () => {
    const r = await createOnce({ key: U1, exists: async () => null, load: async () => null, insert: async () => ({ data: null, error: { message: "boom" } }) });
    assert.deepEqual(r, { kind: "error", message: "boom" });
  });
});
