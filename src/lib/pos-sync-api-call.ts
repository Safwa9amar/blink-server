// Blink POS offline sync — the generic `api.call` operation kind.
//
// A till queues an ordinary POS API write while offline: { method, path, body? }. On sync, this handler replays it IN-PROCESS
// through the real app (no network), with the Authorization header of the sync push request, so the real route's validation,
// role check and business rules run unchanged. Exactly-once comes from runOps (op_id); a duplicate push returns the stored
// outcome and never reaches this handler.
//
// ─── THE ALLOWLIST (API_CALL_ALLOWLIST below is the ONLY thing that decides what may be replayed) ─────────────────────────
// ALLOWED (every one is a plain database write by an authenticated till; nothing moves money outside Blink, calls an outside
// service, or needs a secret computed at call time):
//   repairs   POST /pos/repairs, PATCH /pos/repairs/:id, POST .../:id/{status,events,notified,parts,payments,collect,warranty},
//             DELETE /pos/repairs/parts/:partId, DELETE /pos/repairs/:id           repair tickets (payments/collect only record
//             what the till took in cash)
//   repairs   POST /pos/repairs/purchases, POST /pos/repairs/purchases/items/:itemId/assign, DELETE /pos/repairs/purchases/:id
//             spare-part purchase receipts (typed in; the photo is part of the body)
//   settings  PUT /pos/settings, PUT /pos/settings/offline                          invoice header / offline limits (jsonb on stores)
//   reports   POST /pos/reports/history, DELETE /pos/reports/history/:id            saving / deleting an already-generated report
//   zakat     PUT /pos/zakat/settings, POST|DELETE /pos/zakat/assessments[/:id], POST|DELETE /pos/zakat/payments[/:id]
//             records only ("Blink never moves the money")
//   merchant  PATCH /notifications/read-all, PATCH /notifications/:id/read           (no body)
//             PATCH /merchant/suggestions/:id            body exactly { status: new|applied|dismissed }
//             PATCH /merchant/stores/:id                 body exactly { weekly_goal: number >= 0 } (the store's general update
//                                                        route: nothing else may ride along)
//             All four accept the POS token ("manage": owner or manager, session store only), are idempotent absolute writes
//             (mark read / set a status / set a number), move no money and call nothing outside.
// DENIED (api_call_not_allowed), by family:
//   /pos/auth/*                       login / OTP / OAuth / refresh / logout / store switch / onboarding: credentials and sessions
//   /pos/staff/*                      staff CRUD needs a PIN (a secret hashed at call time: would sit in clear text in the till's queue)
//                                     and unlock / lock change the session itself
//   /pos/sync/*                       the sync endpoints themselves (no recursion, no device/issue management through the queue)
//   /pos/flexy/*                      Flexy top-ups, vouchers, wallet top-ups: spend real money / call an outside provider
//   /pos/invoice-scans/*              AI vision (LLM) scanning and the phone-upload links
//   /pos/repairs/purchases/scan       AI vision (LLM) receipt scan
//   /pos/reports/ai                   AI report generation (LLM)
//   /pos/backup/*                     backup / restore (restore replaces the whole store)
//   /pos/sales/*                      dedicated kinds: sale.create, sale.cancel
//   /pos/customers/*                  dedicated kinds: customer.create|update|delete|payment|payment.void|writeoff|remind (remind sends an SMS)
//   /pos/finance/*                    dedicated kinds: expense.* / income.* and their categories
//   /pos/catalog/*                    dedicated kinds: product.*, category.*, stock.adjust (and bulk import/delete, library,
//                                     image-from-url which fetches an outside URL, are not offline)
//   /pos/suppliers/*                  dedicated kinds: supplier.*, supplier.payment.*, po.*, directPurchase.* (credits belong to the
//                                     same supplier ledger)
//   everything else, and every GET    reads are cached by the front-end, not queued; unknown paths (outside /pos too) are refused
// Account deletion and the pricing / notifications / stores / earnings areas do not exist under /pos in this server.
//
// ─── Contract ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
//   payload  { method: "POST"|"PUT"|"PATCH"|"DELETE", path: "/pos/...", body?: unknown }
//   2xx                -> applied, result = response JSON (> 16 KB: only its top-level scalar fields, `id` / `*_id` / `*id` fields,
//                         and `{ id }` of top-level objects, so `{{op:..:ticket.id}}` still works)
//   other 4xx          -> rejected, code = response.code ?? "http_<status>", error = response.error / message
//   401 code session_ended -> SessionEndedError: runOps releases the claim and re-throws, the push/rescue answers 401 session_ended
//                         (exactly what the auth middleware answers a push sent on a dead session); nothing is recorded.
//   401 (token_expired, stale_token), 408, 423 (till locked), 429, 5xx, thrown error, in-process app missing -> TRANSIENT: this handler THROWS, so runOps releases the claim and
//                         answers `retry` (nothing recorded); after MAX_HANDLER_ATTEMPTS tries the op is recorded handler_failed.
//   not on the allowlist / bad payload -> rejected api_call_not_allowed / invalid_payload
//   idempotency: every dispatch carries `Idempotency-Key: <op_id>`. Routes that insert a row with a client-suppliable id
//     (POST /pos/reports/history, POST /pos/zakat/payments) use it as the row id, so a re-dispatch after a crash returns the same
//     row instead of a second one; POST /pos/zakat/assessments is an upsert on (store, hawl_date). The repair routes go through
//     SQL functions that generate their own ids: they cannot honour it without a migration (see the commit message).
//   placeholder `{{op:<op_id>:<field>}}` (path and every string in body, deep): replaced by the dot-path `field` of the stored
//     `result` of that earlier op of the SAME till (same store + device); it must be `applied`, else rejected dependency_failed.
// ─── Trust model ───────────────────────────────────────────────────────────────────────────────────────────────────────────
//   TWO checks, the stricter wins: (1) the op's recorded author (staff_id, resolved by runOps exactly as for the other kinds) must
//   be in the allowlist entry's roles; (2) the real route then runs under the TOKEN's session, so its own requirePosRole applies to
//   whoever is unlocked on the pushing till. Records written by the route are attributed to the token's staff/actor (as an online
//   call would be), not to the op's author.
import { env } from "../config/env";
import { SessionEndedError, type ApiCaller, type OpContext, type OpHandler, type OpOutcome, type OpResultsLookup } from "./pos-sync";
import type { PosStaffRole } from "./pos-auth";
import { supabaseAdmin } from "./supabase";

type Method = "POST" | "PUT" | "PATCH" | "DELETE";
const R_REPAIR: readonly PosStaffRole[] = ["manager", "repair"];
const R_MANAGER: readonly PosStaffRole[] = ["manager"];

export interface ApiCallRule {
  method: Method;
  /** Segments starting with ":" match one id-like segment ([A-Za-z0-9_-], 1-64 chars). Everything else is literal and case-sensitive. */
  pattern: string;
  /** Staff roles the op's author may have (the owner, null, always passes); mirrors the route's own requirePosRole. */
  roles: readonly PosStaffRole[];
  why: string;
  /** Extra check on the (final, placeholder-substituted) body; the call is refused api_call_not_allowed when it returns false. */
  body?: (body: unknown) => boolean;
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** No body at all, or an empty object. */
const noBody = (b: unknown) => b === undefined || b === null || (isPlain(b) && Object.keys(b).length === 0);
/** Exactly the listed keys (nothing else may ride along on a call that is allowed for one purpose only). */
const onlyKeys = (b: unknown, keys: string[]) => isPlain(b) && Object.keys(b).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(b, k));
const goalBody = (b: unknown) => onlyKeys(b, ["weekly_goal"]) && typeof (b as { weekly_goal: unknown }).weekly_goal === "number" && Number.isFinite((b as { weekly_goal: number }).weekly_goal) && (b as { weekly_goal: number }).weekly_goal >= 0 && (b as { weekly_goal: number }).weekly_goal <= 99_999_999_999;
const suggestionBody = (b: unknown) => onlyKeys(b, ["status"]) && ["new", "applied", "dismissed"].includes((b as { status: string }).status);

export const API_CALL_ALLOWLIST: readonly ApiCallRule[] = [
  { method: "POST", pattern: "/pos/repairs", roles: R_REPAIR, why: "open a repair ticket" },
  { method: "PATCH", pattern: "/pos/repairs/:id", roles: R_REPAIR, why: "edit a repair ticket" },
  { method: "POST", pattern: "/pos/repairs/:id/status", roles: R_REPAIR, why: "change a ticket's status" },
  { method: "POST", pattern: "/pos/repairs/:id/events", roles: R_REPAIR, why: "add a note to a ticket" },
  { method: "POST", pattern: "/pos/repairs/:id/notified", roles: R_REPAIR, why: "record that the customer was told" },
  { method: "POST", pattern: "/pos/repairs/:id/parts", roles: R_REPAIR, why: "add a part to a ticket" },
  { method: "DELETE", pattern: "/pos/repairs/parts/:partId", roles: R_REPAIR, why: "remove a part from a ticket" },
  { method: "POST", pattern: "/pos/repairs/:id/payments", roles: R_REPAIR, why: "record a payment taken for a ticket" },
  { method: "POST", pattern: "/pos/repairs/:id/collect", roles: R_REPAIR, why: "hand the device back" },
  { method: "POST", pattern: "/pos/repairs/:id/warranty", roles: R_REPAIR, why: "open a warranty ticket" },
  { method: "DELETE", pattern: "/pos/repairs/:id", roles: R_REPAIR, why: "delete a ticket" },
  { method: "POST", pattern: "/pos/repairs/purchases", roles: R_REPAIR, why: "record a spare-part purchase" },
  { method: "POST", pattern: "/pos/repairs/purchases/items/:itemId/assign", roles: R_REPAIR, why: "fit a purchased item to a ticket" },
  { method: "DELETE", pattern: "/pos/repairs/purchases/:id", roles: R_REPAIR, why: "delete a spare-part purchase" },
  { method: "PUT", pattern: "/pos/settings", roles: R_REPAIR, why: "invoice header / footer settings" },
  { method: "PUT", pattern: "/pos/settings/offline", roles: R_MANAGER, why: "offline warn / block hours" },
  { method: "POST", pattern: "/pos/reports/history", roles: R_REPAIR, why: "save a generated report" },
  { method: "DELETE", pattern: "/pos/reports/history/:id", roles: R_REPAIR, why: "delete a saved report" },
  { method: "PUT", pattern: "/pos/zakat/settings", roles: R_MANAGER, why: "zakat settings" },
  { method: "POST", pattern: "/pos/zakat/assessments", roles: R_MANAGER, why: "save a zakat calculation" },
  { method: "DELETE", pattern: "/pos/zakat/assessments/:id", roles: R_MANAGER, why: "delete a zakat calculation" },
  { method: "POST", pattern: "/pos/zakat/payments", roles: R_MANAGER, why: "record a zakat payment (record only)" },
  { method: "DELETE", pattern: "/pos/zakat/payments/:id", roles: R_MANAGER, why: "delete a zakat payment record" },
  // Blink merchant endpoints the POS also calls. They accept the POS token (posMerchantAccess "manage": owner or manager, session store only).
  { method: "PATCH", pattern: "/notifications/read-all", roles: R_MANAGER, why: "mark the merchant feed as read", body: noBody },
  { method: "PATCH", pattern: "/notifications/:id/read", roles: R_MANAGER, why: "mark one notification as read", body: noBody },
  { method: "PATCH", pattern: "/merchant/suggestions/:id", roles: R_MANAGER, why: "apply / dismiss a strategy suggestion", body: suggestionBody },
  { method: "PATCH", pattern: "/merchant/stores/:id", roles: R_MANAGER, why: "set the weekly sales goal (only that field)", body: goalBody },
];

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const METHODS = new Set<string>(["POST", "PUT", "PATCH", "DELETE"]);
const MAX_PATH = 300;
const MAX_BODY_CHARS = 2_000_000;
/** A stored result above this many JSON characters is cut down to its top-level scalars and `id`. */
export const MAX_RESULT_CHARS = 16 * 1024;

/**
 * The allowlist rule for a call, or null. Strict on purpose: no query string, fragment, percent-escape, backslash, dot segment,
 * empty segment (double slash), trailing slash, whitespace/control character or upper-case literal ever matches.
 */
export function matchAllowlist(method: unknown, path: unknown): ApiCallRule | null {
  if (typeof method !== "string" || !METHODS.has(method)) return null;
  if (typeof path !== "string" || path.length > MAX_PATH || !/^\/[A-Za-z0-9_\-/]+$/.test(path)) return null;
  const segs = path.split("/").slice(1);
  if (segs.some((s) => s === "" || s === "." || s === "..")) return null;
  for (const rule of API_CALL_ALLOWLIST) {
    if (rule.method !== method) continue;
    const pat = rule.pattern.split("/").slice(1);
    if (pat.length !== segs.length) continue;
    if (pat.every((p, i) => (p.startsWith(":") ? SEGMENT.test(segs[i]) : p === segs[i]))) return rule;
  }
  return null;
}

// ─── placeholders ────────────────────────────────────────────────────────────────────────────────────────────────────────
const PLACEHOLDER = /\{\{op:([0-9a-fA-F-]{36}):([A-Za-z0-9_.-]{1,100})\}\}/g;

/** Every referenced op id in the path and (deep) in the body's strings. */
export function placeholderOps(path: string, body: unknown): string[] {
  const ids = new Set<string>();
  const scan = (s: string) => {
    for (const m of s.matchAll(PLACEHOLDER)) ids.add(m[1].toLowerCase());
  };
  const walk = (v: unknown): void => {
    if (typeof v === "string") scan(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  scan(path);
  walk(body);
  return [...ids];
}

class DependencyError extends Error {}

const pick = (result: unknown, field: string): unknown => {
  let cur: unknown = result;
  for (const key of field.split(".")) {
    if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
};

/** Replaces every token. Throws DependencyError for an unknown / unapplied op, a missing field or a non-scalar value. */
export function substitute(path: string, body: unknown, results: Record<string, { status: string; result?: unknown }>): { path: string; body: unknown } {
  const value = (id: string, field: string): string | number | boolean => {
    const known = results[id.toLowerCase()];
    if (!known) throw new DependencyError(`The earlier record ${id} this one needs never reached Blink.`);
    if (known.status !== "applied") throw new DependencyError(`The earlier record ${id} this one needs was not applied (${known.status}).`);
    const v = pick(known.result, field);
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") throw new DependencyError(`The earlier record ${id} has no "${field}" to use.`);
    return v;
  };
  const inPath = path.replace(PLACEHOLDER, (_m, id: string, field: string) => {
    const v = String(value(id, field));
    if (!SEGMENT.test(v)) throw new DependencyError(`The value of "${field}" from record ${id} cannot be used in a path.`);
    return v;
  });
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const whole = v.match(new RegExp(`^${PLACEHOLDER.source}$`));
      if (whole) return value(whole[1], whole[2]); // a lone token keeps the value's type
      return v.replace(PLACEHOLDER, (_m, id: string, field: string) => String(value(id, field)));
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { path: inPath, body: walk(body) };
}

// ─── outcome mapping ─────────────────────────────────────────────────────────────────────────────────────────────────────
/** The response as stored: small -> as is; big -> top-level scalar fields and `id` only. */
export function trimResult(body: unknown): unknown {
  let size: number;
  try {
    size = JSON.stringify(body)?.length ?? 0;
  } catch {
    size = Infinity;
  }
  if (size <= MAX_RESULT_CHARS) return body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return { truncated: true };
  const out: Record<string, unknown> = { truncated: true };
  for (const [k, v] of Object.entries(body)) {
    if (v === null || ["string", "number", "boolean"].includes(typeof v)) out[k] = typeof v === "string" ? v.slice(0, 500) : v;
    else if (isPlain(v) && (typeof v.id === "string" || typeof v.id === "number")) out[k] = { id: typeof v.id === "string" ? v.id.slice(0, 500) : v.id }; // `ticket.id` survives
    else if (/ids?$/i.test(k) && v !== undefined && JSON.stringify(v).length <= 1024) out[k] = v; // `job_id`, `part_ids`, `jobId`…
  }
  return out;
}

const messageOf = (body: unknown, status: number): string => {
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const m = o.error ?? o.message;
  return (typeof m === "string" && m ? m : `The server answered ${status}.`).slice(0, 300);
};

/** 2xx applied; 401/408/429/5xx throw (transient); every other status is a refusal. */
export function mapResponse(status: number, body: unknown): OpOutcome {
  if (status >= 200 && status < 300) return { status: "applied", result: trimResult(body) };
  const code0 = isPlain(body) && typeof body.code === "string" ? body.code : null;
  // The till's session is over (revoked / expired for good): retrying cannot help. runOps turns this into the push's own 401 session_ended.
  if (status === 401 && code0 === "session_ended") throw new SessionEndedError();
  // Other 401s (token_expired, stale_token: the till refreshes its token) and a locked till (423 till_locked: until a PIN unlocks it) pass.
  if (status === 401 || status === 408 || status === 423 || status === 429 || status >= 500) throw new Error(`api.call: transient ${status}`);
  const code = body && typeof body === "object" && typeof (body as Record<string, unknown>).code === "string" ? ((body as Record<string, unknown>).code as string) : `http_${status}`;
  return { status: "rejected", code, error: messageOf(body, status) };
}

const reject = (code: string, error: string): OpOutcome => ({ status: "rejected", code, error });

export const API_CALL_HANDLER: OpHandler = async (ctx: OpContext, payload: unknown) => {
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  if (typeof p.method !== "string" || typeof p.path !== "string") return reject("invalid_payload", "An api.call needs a method and a path.");
  const method = p.method;
  const rule = matchAllowlist(method, p.path.replace(PLACEHOLDER, "x"));
  if (!rule) return reject("api_call_not_allowed", "This call cannot be replayed offline.");
  // The op's author must be allowed to make this call (the route checks the token's session on top of this).
  if (ctx.staffRole !== null && !rule.roles.includes(ctx.staffRole)) return reject("pos_role_denied", `This call needs the owner or a ${rule.roles.join(" | ")}.`);
  let bodyChars = 0;
  try {
    bodyChars = p.body === undefined ? 0 : (JSON.stringify(p.body)?.length ?? 0);
  } catch {
    return reject("invalid_payload", "The body is not valid JSON.");
  }
  if (bodyChars > MAX_BODY_CHARS) return reject("invalid_payload", "The body is too large.");

  let finalPath = p.path;
  let body = p.body;
  const refs = placeholderOps(p.path, p.body);
  if (refs.length) {
    if (refs.includes(ctx.opId.toLowerCase())) return reject("dependency_failed", "A record cannot use its own result.");
    if (!ctx.opResults) throw new Error("api.call: op result lookup not available");
    const known = await ctx.opResults(refs);
    if (Object.values(known).some((k) => k.status === "processing")) throw new Error("api.call: an earlier record is still being processed");
    try {
      ({ path: finalPath, body } = substitute(p.path, p.body, known));
    } catch (e) {
      if (e instanceof DependencyError) return reject("dependency_failed", e.message);
      throw e;
    }
  }
  // The final path must be a permitted one (a placeholder cannot turn a denied path into a call) and the final author / body rules hold.
  const finalRule = matchAllowlist(method, finalPath);
  if (!finalRule || (finalRule.body && !finalRule.body(body))) return reject("api_call_not_allowed", "This call cannot be replayed offline.");
  if (ctx.staffRole !== null && !finalRule.roles.includes(ctx.staffRole)) return reject("pos_role_denied", `This call needs the owner or a ${finalRule.roles.join(" | ")}.`);
  if (!ctx.callApi) throw new Error("api.call: dispatcher not available");
  // The op id rides along as an idempotency key: create routes that can honour it (see lib/pos-idempotency.ts) never create twice.
  const res = await ctx.callApi({ method, path: finalPath, body, idempotencyKey: ctx.opId });
  return mapResponse(res.status, res.body);
};

// ─── wiring: the real app, in-process ────────────────────────────────────────────────────────────────────────────────────
let posApp: { request: (input: string, init?: RequestInit) => Response | Promise<Response> } | null = null;

/** Called once by src/app.ts after the routes are mounted. */
export function registerPosApp(app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> }): void {
  posApp = app;
}

/** An ApiCaller that replays through the registered app with the push request's own Authorization header. */
export function inProcessCaller(authorization: string | undefined): ApiCaller {
  return async ({ method, path, body, idempotencyKey }) => {
    if (!posApp) throw new Error("api.call: app not registered");
    if (!authorization) throw new Error("api.call: no Authorization header");
    const res = await posApp.request(`http://pos.internal${env.BASE_PATH}${path}`, {
      method,
      headers: { authorization, ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text.slice(0, 300) };
      }
    }
    return { status: res.status, body: parsed };
  };
}

/** Stored results of this till's earlier operations (same store AND device). */
export function deviceOpResults(storeId: string, deviceId: string): OpResultsLookup {
  return async (opIds) => {
    const { data, error } = await supabaseAdmin.from("pos_sync_ops").select("op_id, status, result").eq("store_id", storeId).eq("device_id", deviceId).in("op_id", opIds);
    if (error) throw new Error(error.message);
    const out: Record<string, { status: string; result?: unknown }> = {};
    for (const r of data ?? []) out[(r.op_id as string).toLowerCase()] = { status: r.status as string, result: ((r.result ?? {}) as { result?: unknown }).result };
    return out;
  };
}

/** The `api.call` additions to a sync request's OpContext. */
export function apiCallContext(authorization: string | undefined, storeId: string, deviceId: string): Pick<OpContext, "callApi" | "opResults"> {
  return { callApi: inProcessCaller(authorization), opResults: deviceOpResults(storeId, deviceId) };
}
