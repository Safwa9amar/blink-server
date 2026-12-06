import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { finishPosToken, requirePosRole } from "../middleware/pos-auth";
import { PUSH_MAX_BYTES } from "../routes/pos/sync";
import { RESCUE_MAX_BYTES } from "./pos-sync-rescue";
import type { PosClaims, PosPrincipalState } from "./pos-auth";
import { REPLAY_ROLE_HEADER, REPLAY_SECRET_HEADER, REPLAY_STAFF_HEADER, replayGate, replayHeaders, replayOf, trustedIdempotencyHeader } from "./pos-replay-trust";
import { API_CALL_HANDLER, IN_PROCESS_TIMEOUT_MS, MAX_BODY_DEPTH, MAX_PLACEHOLDERS, MAX_RESULT_CHARS, MAX_RESULT_KEYS, apiCallContext, effectiveAuthor, inProcessCaller, registerPosApp, trimResult } from "./pos-sync-api-call";
import { MAX_HANDLER_ATTEMPTS, runOps, SessionEndedError, type OpContext, type RunDeps, type SyncOp } from "./pos-sync";
import { SYNC_HANDLERS } from "./pos-sync-handlers";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U3 = "33333333-3333-4333-8333-333333333333";
const OP = "99999999-9999-4999-8999-999999999999";
const MGR = { staffId: U1, role: "manager" as const };
const CASHIER = { staffId: U2, role: "cashier" as const };
const OWNER = { staffId: null, role: null };

/** A tiny app shaped like src/app.ts: the gate first, then routes, optionally under a base path. */
function tinyApp(base = "") {
  const app = new Hono().basePath(base);
  app.use("/*", replayGate);
  app.all("/pos/echo", (c) =>
    c.json({
      trusted: replayOf(c) ?? null,
      secretHeader: c.req.header(REPLAY_SECRET_HEADER) ?? null,
      roleHeader: c.req.header(REPLAY_ROLE_HEADER) ?? null,
      staffHeader: c.req.header(REPLAY_STAFF_HEADER) ?? null,
      idem: trustedIdempotencyHeader(c) ?? null,
    })
  );
  return app;
}
const get = async (app: Hono, url: string, headers: Record<string, string>) => (await (await app.request(url, { method: "POST", headers })).json()) as any;

describe("replay gate: the internal headers cannot come from the network", () => {
  it("forged headers without the secret are ignored and stripped", async () => {
    const r = await get(tinyApp(), "http://x/pos/echo", { [REPLAY_ROLE_HEADER]: "owner", [REPLAY_STAFF_HEADER]: "", "idempotency-key": OP });
    assert.equal(r.trusted, null);
    assert.equal(r.roleHeader, null);
    assert.equal(r.idem, null);
  });
  it("a wrong secret is ignored (and stripped), whatever the role claimed", async () => {
    const r = await get(tinyApp(), "http://x/pos/echo", { [REPLAY_SECRET_HEADER]: "not-the-secret", [REPLAY_ROLE_HEADER]: "owner", "idempotency-key": OP });
    assert.equal(r.trusted, null);
    assert.equal(r.secretHeader, null);
    assert.equal(r.idem, null);
  });
  it("the real secret marks the request trusted with the author, and the Idempotency-Key counts", async () => {
    const r = await get(tinyApp(), "http://x/pos/echo", { ...replayHeaders(MGR), "idempotency-key": OP });
    assert.deepEqual(r.trusted, { staffId: U1, role: "manager" });
    assert.equal(r.idem, OP);
    assert.equal(r.secretHeader, null); // not left for anything downstream
    const o = await get(tinyApp(), "http://x/pos/echo", replayHeaders(OWNER));
    assert.deepEqual(o.trusted, { staffId: null, role: null });
  });
  it("a valid secret with a malformed author is not trusted", async () => {
    const h = replayHeaders(MGR);
    for (const bad of [{ [REPLAY_ROLE_HEADER]: "admin" }, { [REPLAY_STAFF_HEADER]: "" }, { [REPLAY_STAFF_HEADER]: "nope" }, { [REPLAY_ROLE_HEADER]: "owner" }] as Record<string, string>[]) {
      assert.equal((await get(tinyApp(), "http://x/pos/echo", { ...h, ...bad })).trusted, null, JSON.stringify(bad));
    }
  });
});

describe("inProcessCaller + registerPosApp against a real Hono app", () => {
  it("replays through the registered app with the author headers and idempotency key (no BASE_PATH)", async () => {
    const app = tinyApp();
    registerPosApp(app);
    const res = await inProcessCaller("Bearer tok", { basePath: "" })({ method: "POST", path: "/pos/echo", body: { a: 1 }, idempotencyKey: OP, author: MGR });
    assert.equal(res.status, 200);
    assert.deepEqual((res.body as any).trusted, { staffId: U1, role: "manager" });
    assert.equal((res.body as any).idem, OP);
  });
  it("honours a BASE_PATH", async () => {
    const res = await inProcessCaller("Bearer tok", { app: tinyApp("/blink"), basePath: "/blink" })({ method: "POST", path: "/pos/echo", author: OWNER });
    assert.equal(res.status, 200);
    assert.deepEqual((res.body as any).trusted, { staffId: null, role: null });
    // the wrong base path misses the route: a 404, never a trusted answer
    const miss = await inProcessCaller("Bearer tok", { app: tinyApp("/blink"), basePath: "" })({ method: "POST", path: "/pos/echo", author: OWNER });
    assert.equal(miss.status, 404);
  });
  it("needs the app, a token and an author", async () => {
    await assert.rejects(inProcessCaller(undefined, { app: tinyApp() })({ method: "POST", path: "/pos/echo", author: OWNER }), /Authorization/);
    await assert.rejects(inProcessCaller("Bearer t", { app: tinyApp() })({ method: "POST", path: "/pos/echo" }), /author/);
  });
  it("a route that does not answer in time becomes a thrown (transient, counted) error", async () => {
    const app = new Hono();
    app.post("/pos/slow", async (c) => (await new Promise((r) => setTimeout(r, 300)), c.json({ ok: true })));
    await assert.rejects(inProcessCaller("Bearer t", { app, basePath: "", timeoutMs: 20 })({ method: "POST", path: "/pos/slow", author: OWNER }), /no answer within 20 ms/);
    assert.ok(IN_PROCESS_TIMEOUT_MS < 60_000);
  });
});

const op = (payload: unknown, attempts = 0): SyncOp => ({ op_id: OP, seq: 1, kind: "api.call", occurred_at: "2026-12-06T10:00:00.000Z", payload, attempts });
function depsFor(answer: () => Promise<{ status: number; body: unknown }>, who: { staffId: string | null; staffRole: any } = { staffId: null, staffRole: null }) {
  const log = { finished: 0, released: 0 };
  const deps: RunDeps = {
    handlers: SYNC_HANDLERS,
    ctx: { storeId: "s", deviceId: "d", actorUserId: "u", callApi: async () => answer(), opResults: async () => ({}) },
    serverNow: new Date("2026-12-06T10:00:30.000Z"),
    deviceNow: "2026-12-06T10:00:30.000Z",
    resolveStaff: async () => who,
    claim: async () => ({ state: "new" }),
    finish: async () => void log.finished++,
    release: async () => void log.released++,
    statusOf: async () => ({}),
  };
  return { deps, log };
}
const CALL = { method: "PUT", path: "/pos/settings/offline", body: {} };

describe("423 / 403 / dead session / timeout through runOps", () => {
  it("423 and 429 and a refreshable 401 are deferred: retry, never handler_failed, even past the attempt limit", async () => {
    for (const [status, body] of [[423, { code: "till_locked" }], [429, {}], [401, { code: "stale_token" }], [401, { code: "token_expired" }]] as const) {
      const { deps, log } = depsFor(async () => ({ status, body }));
      const r = await runOps([op(CALL, MAX_HANDLER_ATTEMPTS + 5)], deps);
      assert.equal(r[0].status, "retry", String(status));
      assert.equal(log.finished, 0);
      assert.equal(log.released, 1);
    }
  });
  it("5xx, a thrown error and a timeout still count: from MAX_HANDLER_ATTEMPTS they are recorded handler_failed", async () => {
    for (const answer of [async () => ({ status: 503, body: {} }), async () => { throw new Error("boom"); }]) {
      const early = await runOps([op(CALL, 0)], depsFor(answer).deps);
      assert.equal(early[0].status, "retry");
      const late = await runOps([op(CALL, MAX_HANDLER_ATTEMPTS)], depsFor(answer).deps);
      assert.equal(late[0].status, "rejected");
      assert.equal(late[0].code, "handler_failed");
    }
    const slow = new Hono().put("/pos/settings/offline", async (c) => (await new Promise((r) => setTimeout(r, 200)), c.json({})));
    const timed = inProcessCaller("Bearer t", { app: slow, basePath: "", timeoutMs: 20 });
    assert.equal((await runOps([op(CALL, 0)], depsFor(() => timed({ method: "PUT", path: "/pos/settings/offline", author: OWNER })).deps))[0].status, "retry");
    assert.equal((await runOps([op(CALL, MAX_HANDLER_ATTEMPTS)], depsFor(() => timed({ method: "PUT", path: "/pos/settings/offline", author: OWNER })).deps))[0].code, "handler_failed");
  });
  it("a 403 pos_role_denied from the route is a final refusal; a dead session ends the push", async () => {
    const r = await runOps([op(CALL)], depsFor(async () => ({ status: 403, body: { code: "pos_role_denied", error: "no" } })).deps);
    assert.equal(r[0].status, "rejected");
    assert.equal(r[0].code, "pos_role_denied");
    await assert.rejects(runOps([op(CALL)], depsFor(async () => ({ status: 401, body: { code: "session_ended" } })).deps), SessionEndedError);
  });
  it("check 1 (the author's role against the allowlist) is unchanged: a cashier author is refused before any dispatch", async () => {
    let calls = 0;
    const { deps } = depsFor(async () => (calls++, { status: 200, body: {} }), { staffId: U2, staffRole: "cashier" });
    const r = await runOps([op(CALL)], deps);
    assert.equal(r[0].code, "pos_role_denied");
    assert.equal(calls, 0);
  });
  it("the handler dispatches AS the op's author (manager author -> manager headers)", async () => {
    let seen: any;
    const { deps } = depsFor(async () => ({ status: 200, body: {} }), { staffId: U1, staffRole: "manager" });
    deps.ctx.callApi = async (req) => ((seen = req), { status: 200, body: {} });
    const r = await runOps([op(CALL)], deps);
    assert.equal(r[0].status, "applied");
    assert.deepEqual(seen.author, { staffId: U1, role: "manager" });
  });
});

// A principal as posPrincipal would answer it.
const claims = (staff_id?: string): PosClaims => ({ typ: "pos", sub: "user", sid: "sess", store_id: "store-1", ...(staff_id ? { staff_id, staff_role: "cashier" } : {}), iat: 0, exp: 9e9 } as any);
const principal = (o: { locked?: boolean; staff?: { id: string; role: "manager" | "cashier" | "repair"; name: string } | null; ok?: boolean }): PosPrincipalState =>
  o.ok === false ? { ok: false, reason: "ended" } : ({ ok: true, user: { id: "user" } as any, staff: o.staff ?? null, staffId: o.staff?.id ?? null, locked: !!o.locked } as any);

/** posAuth's shape with a fake principal chosen by the test, then a manager-only route like the real ones. */
function authApp(state: PosPrincipalState, claimStaff?: string) {
  const app = new Hono<any>();
  app.use("/*", replayGate);
  app.use("/*", async (c, next) => {
    const r = await finishPosToken(c as any, claims(claimStaff), state, async () => "Name");
    if ("res" in r) return r.res;
    c.set("pos", r.pos);
    c.set("userId", r.user.id);
    await next();
  });
  app.post("/pos/settings/offline", requirePosRole("manager"), (c) => c.json({ staff: (c.get("pos") as any).staff, storeId: (c.get("pos") as any).storeId }));
  app.post("/pos/staff/unlock", (c) => c.json({ ok: true }));
  return app;
}
const send = async (app: Hono<any>, path: string, headers: Record<string, string> = {}) => {
  const res = await app.request(`http://x${path}`, { method: "POST", headers });
  return { status: res.status, body: (await res.json()) as any };
};

describe("middleware: a trusted replay is authorised as the op's author", () => {
  const cashierDesk = principal({ staff: { id: U2, role: "cashier", name: "C" } });
  const lockedDesk = principal({ locked: true });
  it("a locked till refuses a normal call (423) but passes a trusted replay; the lock screen's own routes are unchanged", async () => {
    assert.equal((await send(authApp(lockedDesk), "/pos/settings/offline")).status, 423);
    const ok = await send(authApp(lockedDesk), "/pos/settings/offline", replayHeaders(MGR));
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.staff, { id: U1, role: "manager", name: "Name" });
  });
  it("a cashier unlocked at sync time + a manager-authored op passes; a cashier-authored op to a manager route is still refused", async () => {
    assert.equal((await send(authApp(cashierDesk, U2), "/pos/settings/offline")).status, 403); // the cashier's own call
    assert.equal((await send(authApp(cashierDesk, U2), "/pos/settings/offline", replayHeaders(MGR))).status, 200);
    const denied = await send(authApp(principal({ staff: { id: U1, role: "manager", name: "M" } }), U1), "/pos/settings/offline", replayHeaders(CASHIER));
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "pos_role_denied");
  });
  it("an owner-authored op runs with no staff (attribution to the owner)", async () => {
    const r = await send(authApp(cashierDesk, U2), "/pos/settings/offline", replayHeaders(OWNER));
    assert.equal(r.status, 200);
    assert.equal(r.body.staff, null);
  });
  it("forged headers on a locked / cashier till change nothing", async () => {
    const forged = { [REPLAY_ROLE_HEADER]: "owner", [REPLAY_STAFF_HEADER]: "", [REPLAY_SECRET_HEADER]: "guess" };
    assert.equal((await send(authApp(lockedDesk), "/pos/settings/offline", forged)).status, 423);
    assert.equal((await send(authApp(cashierDesk, U2), "/pos/settings/offline", forged)).status, 403);
  });
  it("authentication is NOT skipped: a dead session and a stale token still answer 401 to a trusted replay", async () => {
    const dead = await send(authApp(principal({ ok: false })), "/pos/settings/offline", replayHeaders(MGR));
    assert.equal(dead.status, 401);
    assert.equal(dead.body.code, "session_ended");
    const stale = await send(authApp(cashierDesk, U3), "/pos/settings/offline", replayHeaders(MGR)); // token names another staff than the session
    assert.equal(stale.status, 401);
    assert.equal(stale.body.code, "stale_token");
  });
  it("the principal keeps the token's store", async () => {
    assert.equal((await send(authApp(lockedDesk), "/pos/settings/offline", replayHeaders(MGR))).body.storeId, "store-1");
  });
});

describe("rescue: an api.call author never exceeds the uploader", () => {
  it("effectiveAuthor takes the lower of the claimed author and the uploading session", () => {
    const c = (staffId: string | null, staffRole: any, cap?: any) => effectiveAuthor({ staffId, staffRole, authorCap: cap });
    assert.deepEqual(c(null, null), OWNER); // no cap = a normal push, unchanged
    assert.deepEqual(c(null, null, { staffId: U1, staffRole: "manager" }), MGR); // staff_id:null in a rescue = at most the uploader
    assert.deepEqual(c(U2, "repair", { staffId: U1, staffRole: "manager" }), { staffId: U2, role: "repair" }); // lower claimed stays
    assert.deepEqual(c(U1, "manager", { staffId: null, staffRole: null }), MGR); // owner uploading: the manager claim stays
    assert.deepEqual(c(null, null, { staffId: null, staffRole: null }), OWNER);
    assert.deepEqual(c(U1, "manager", { staffId: U2, staffRole: "repair" }), { staffId: U2, role: "repair" });
  });
  it("a tampered owner-level op in a repair-role uploader's rescue is refused; under a manager it runs as the manager", async () => {
    let seen: any = undefined;
    const base: OpContext = { storeId: "s", deviceId: "d", staffId: null, staffRole: null, actorUserId: "u", opId: OP, occurredAt: "2026-12-06T10:00:00.000Z", callApi: async (r) => ((seen = r), { status: 200, body: {} }) };
    const refused = await API_CALL_HANDLER({ ...base, authorCap: { staffId: U2, staffRole: "repair" } }, CALL);
    assert.equal((refused as any).code, "pos_role_denied");
    assert.equal(seen === undefined, true);
    const ok = await API_CALL_HANDLER({ ...base, authorCap: { staffId: U1, staffRole: "manager" } }, CALL);
    assert.equal(ok.status, "applied");
    assert.deepEqual((seen as any).author, MGR);
  });
  it("apiCallContext carries the cap only when given", () => {
    assert.equal("authorCap" in apiCallContext("Bearer t", "s", "d"), false);
    assert.deepEqual(apiCallContext("Bearer t", "s", "d", { staffId: U1, staffRole: "manager" }).authorCap, { staffId: U1, staffRole: "manager" });
  });
});

describe("resource limits", () => {
  const run = (payload: unknown, known: Record<string, any> = {}) => {
    let calls = 0;
    const c: OpContext = { storeId: "s", deviceId: "d", staffId: null, staffRole: null, actorUserId: "u", opId: OP, occurredAt: "x", callApi: async () => (calls++, { status: 200, body: {} }), opResults: async (ids) => Object.fromEntries(ids.filter((i) => known[i]).map((i) => [i, known[i]])) };
    return API_CALL_HANDLER(c, payload).then((out) => ({ out, calls }));
  };
  const tokens = (n: number, id = U1) => Array.from({ length: n }, () => `{{op:${id}:note}}`);
  const note = (len: number) => ({ [U1]: { status: "applied", result: { note: "a".repeat(len) } } });
  const ZBODY = { method: "POST", path: "/pos/zakat/payments" };

  it("the size limit applies AFTER expansion, as invalid_payload (never a retry)", async () => {
    const { out, calls } = await run({ ...ZBODY, body: { list: tokens(MAX_PLACEHOLDERS) } }, note(100_000)); // 50 x 100 kB = 5 MB sent
    assert.equal((out as any).code, "invalid_payload");
    assert.equal(calls, 0);
    const small = await run({ ...ZBODY, body: { list: tokens(3) } }, note(100));
    assert.equal(small.calls, 1);
  });
  it("too many placeholders is invalid_payload", async () => {
    const { out, calls } = await run({ ...ZBODY, body: { list: tokens(MAX_PLACEHOLDERS + 1) } }, note(1));
    assert.equal((out as any).code, "invalid_payload");
    assert.equal(calls, 0);
  });
  it("a deeply nested body is invalid_payload, never a thrown error (5000 levels used to throw RangeError)", async () => {
    for (const depth of [MAX_BODY_DEPTH + 1, 2000, 5000, 50_000]) {
      let nested: unknown = "x";
      for (let i = 0; i < depth; i++) nested = [nested];
      const { out, calls } = await run({ ...ZBODY, body: { a: nested } });
      assert.equal((out as any).code, "invalid_payload", `depth ${depth}`);
      assert.equal(calls, 0);
    }
    let ok: unknown = "x";
    for (let i = 0; i < 10; i++) ok = { a: ok };
    assert.equal((await run({ ...ZBODY, body: ok })).calls, 1);
  });
  it("trimResult keeps at most MAX_RESULT_KEYS keys, within MAX_RESULT_CHARS, ids first", () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 500; i++) wide[`field_${i}`] = "v".repeat(100);
    wide.ticket_id = "t-1";
    wide.ticket = { id: "t-2" };
    const out = trimResult(wide) as Record<string, unknown>;
    assert.ok(Object.keys(out).length <= MAX_RESULT_KEYS + 1);
    assert.ok(JSON.stringify(out).length <= MAX_RESULT_CHARS);
    assert.equal(out.ticket_id, "t-1");
    assert.deepEqual(out.ticket, { id: "t-2" });
    assert.equal(out.truncated, true);
  });
  it("the push body limit covers any real push and sits above the rescue chunk", () => {
    assert.ok(PUSH_MAX_BYTES >= 4_500_000 + 1_000_000);
    assert.ok(PUSH_MAX_BYTES < 50 * 2_000_000);
    assert.ok(PUSH_MAX_BYTES >= RESCUE_MAX_BYTES);
  });
});
