// POS offline sync — mounted at /pos/sync (routes/pos/index.ts). Any till role.
// push: a till's queued operations, applied once each, in its order (lib/pos-sync.ts).
// pull: rows changed since the cursor + deleted ids. heartbeat: "this till is alive".
// devices: the owner/manager names or retires tills.
import { apiCallContext } from "../../../lib/pos-sync-api-call";
import { pullCursor, runOps, SessionEndedError, type RunDeps, type SyncOp } from "../../../lib/pos-sync";
import { loadStoreOfflineLimits } from "../../../lib/pos-sync-handlers";
import { SYNC_HANDLERS } from "../../../lib/pos-sync-handlers";
import { keepMineProduct, keepMineSupplier, mineFromIssue } from "../../../lib/pos-sync-conflicts";
import { ISSUE_SELECT, toSyncIssue } from "../../../lib/pos-sync-issues";
import { pullChanges } from "../../../lib/pos-sync-pull";
import { opStore, registerDevice, staffResolver } from "../../../lib/pos-sync-store";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosSyncDeviceRow,
  PosSyncDevicesResponse,
  PosSyncHeartbeatResponse,
  PosSyncIssuesResponse,
  PosSyncKeepMineResponse,
  PosSyncPullResponse,
  PosSyncPushResponse,
  posSyncDeviceBody,
  posSyncHeartbeatBody,
  posSyncIssuesQuery,
  posSyncPullQuery,
  posSyncPushBody,
} from "../../../validators/pos-sync";
import { bodyLimit } from "hono/body-limit";
import { RESCUE_MAX_BYTES, rescueDeviceNow, summarize } from "../../../lib/pos-sync-rescue";
import { PosSyncRescueResponse, posSyncRescueBody } from "../../../validators/pos-sync";
import { heartbeatPatch, splitStage4 } from "../../../lib/pos-offline-alerts";
import { afterHeartbeat, afterPush, afterRescueReview, liveSyncDeps, loadPrevDevice, maybeRunOfflineCheck } from "../../../lib/pos-offline-notify";

/** Largest accepted /pos/sync/push body (bytes): see the arithmetic at the route. */
export const PUSH_MAX_BYTES = 8_000_000;

const app = router();

const tillAgent = (c: { req: { header(n: string): string | undefined } }) =>
  (c.req.header("x-till-user-agent") ?? c.req.header("user-agent") ?? null)?.slice(0, 300) ?? null;

/**
 * Contact columns first (last_seen_at, last_sync_at...), then the Stage 4 alert columns in a SEPARATE update whose failure is
 * only logged: if the server is ever deployed before the alerts migration, contact is still recorded.
 */
async function updateDevice(id: string, patch: Record<string, unknown>): Promise<void> {
  const { core, stage4 } = splitStage4(patch);
  if (Object.keys(core).length) {
    const { error } = await supabaseAdmin.from("pos_devices").update(core).eq("id", id);
    if (error) console.error("[pos sync] device update", error.message);
  }
  if (Object.keys(stage4).length) {
    const { error } = await supabaseAdmin.from("pos_devices").update(stage4).eq("id", id);
    if (error) console.error("[pos sync] device update (alert columns)", error.message);
  }
}

const DEVICE_COLS = "id, code, name, last_seen_at, last_sync_at, pending_count, oldest_pending_at, retired_at";
const RETIRED = { error: "This till was retired by the store owner.", code: "device_retired" } as const;
const ENDED = { error: "POS session ended", code: "session_ended" } as const;
/** runOps, or null when a replayed call found the till's session over (answer 401 session_ended, exactly as the auth middleware does for a push on a dead session). */
async function runOpsOrEnded(ops: SyncOp[], deps: RunDeps) {
  try {
    return await runOps(ops, deps);
  } catch (e) {
    if (e instanceof SessionEndedError) return null;
    throw e;
  }
}

const MISMATCH = {
  error: "This till belongs to another store. Sign in to that store, or clear this browser's site data.",
  code: "device_store_mismatch",
} as const;
const FAILED = { error: "This till could not be registered. Please try again.", code: "device_failed" } as const;

// ─── POST /pos/sync/heartbeat ────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/heartbeat",
    operationId: "posSyncHeartbeat",
    tags: ["pos"],
    security: bearer,
    request: { body: { ...json(posSyncHeartbeatBody), required: true } },
    responses: { 200: json(PosSyncHeartbeatResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const body = c.req.valid("json");
    const reg = await registerDevice(storeId, body.device_id, tillAgent(c), body.app_version ?? null);
    if (!reg.ok) return reg.reason === "store_mismatch" ? c.json(MISMATCH, 403) : c.json(FAILED, 400);
    const device = reg.device;
    if (device.retired) return c.json(RETIRED, 403);
    const at = new Date();
    const now = at.toISOString();
    const prev = await loadPrevDevice(device.id);
    await updateDevice(device.id, heartbeatPatch(body, at));
    // The end of an outage ("Till 2 synced 143 records") is announced after the answer is built; never throws.
    // Any till's heartbeat also gives the offline check a chance to run (at most once per 15 minutes).
    maybeRunOfflineCheck();
    void afterHeartbeat(liveSyncDeps(), { id: device.id, store_id: storeId, name: device.name }, prev, body.pending);
    return c.json({ server_now: now, limits: await loadStoreOfflineLimits(storeId), device }, 200);
  }
);

// ─── POST /pos/sync/push ─────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/push",
    operationId: "posSyncPush",
    tags: ["pos"],
    security: bearer,
    // Largest legitimate push: the POS's own front proxy caps a request at 4.5 MB (see RESCUE_MAX_BYTES), and one api.call body is
    // capped at 2,000,000 characters (<= 4 MB even at 2 bytes per character) plus the envelope of the other (small) ops. 8 MB
    // therefore never refuses anything the till can actually send, yet bounds a hostile 50 x 2 MB (100 MB) push.
    middleware: [
      bodyLimit({ maxSize: PUSH_MAX_BYTES, onError: (c) => c.json({ error: "This push is too big. Update the POS and try again.", code: "too_large" }, 413) }),
    ] as const,
    request: { body: { ...json(posSyncPushBody), required: true } },
    responses: { 200: json(PosSyncPushResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");
    const reg = await registerDevice(storeId, body.device_id, tillAgent(c), null);
    if (!reg.ok) return reg.reason === "store_mismatch" ? c.json(MISMATCH, 403) : c.json(FAILED, 400);
    const device = reg.device;
    if (device.retired) return c.json(RETIRED, 403);

    const prev = await loadPrevDevice(device.id);
    const serverNow = new Date();
    const results = await runOpsOrEnded(body.ops, {
      handlers: SYNC_HANDLERS,
      ctx: { storeId, deviceId: device.id, actorUserId: c.get("userId"), ...apiCallContext(c.req.header("Authorization"), storeId, device.id) },
      serverNow,
      deviceNow: body.device_now,
      resolveStaff: staffResolver(storeId, staff ? { id: staff.id, role: staff.role, permissions: staff.permissions ?? null } : null),
      ...opStore(storeId, device.id, c.get("userId")),
    });
    if (!results) return c.json(ENDED, 401);
    const now = serverNow.toISOString();
    await updateDevice(device.id, { last_seen_at: now, last_sync_at: now, closed_cleanly: false, quiet_open_min: 0 });
    void afterPush(liveSyncDeps(), { id: device.id, store_id: storeId, name: device.name }, prev, body.ops, results, serverNow);
    return c.json({ server_now: now, results }, 200);
  }
);

// ─── GET /pos/sync/pull ──────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/pull",
    operationId: "posSyncPull",
    tags: ["pos"],
    security: bearer,
    request: { query: posSyncPullQuery },
    responses: { 200: json(PosSyncPullResponse), 400: errorResponses[400], 401: errorResponses[401] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const { cursor, table, after } = c.req.valid("query");
    const started = new Date();
    try {
      const { tables, resync } = await pullChanges({ storeId, since: cursor ?? null, staffRole: staff?.role ?? null, staffPermissions: staff?.permissions ?? null }, table ? { table, after: after ?? null } : undefined);
      return c.json({ server_now: started.toISOString(), cursor: pullCursor(started), resync, tables }, 200);
    } catch (e) {
      console.error("[pos sync pull]", e instanceof Error ? e.message : e);
      return c.json({ error: "The store data could not be loaded. Please try again.", code: "pull_failed" }, 400);
    }
  }
);

// ─── POST /pos/sync/rescue ───────────────────────────────────────────
// An owner / manager uploads a rescue file made by a till that could not sync (spec §7). The operations go through the
// SAME runOps as a push, as the ORIGINAL till (its receipt numbers, device columns, order, staff), so uploading twice, or
// after the till synced by itself, changes nothing. The uploader is only recorded (rescued_by_device_id, audit table).
app.openapi(
  createRoute({
    method: "post",
    path: "/rescue",
    operationId: "posSyncRescue",
    tags: ["pos"],
    security: bearer,
    middleware: [
      requirePosRole("manager"),
      bodyLimit({ maxSize: RESCUE_MAX_BYTES, onError: (c) => c.json({ error: "This part of the file is too big. Update the POS and try again.", code: "too_large" }, 413) }),
    ] as const,
    request: { body: { ...json(posSyncRescueBody), required: true } },
    responses: { 200: json(PosSyncRescueResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");
    if (body.store_id !== storeId) {
      return c.json({ error: "This rescue file belongs to another store.", code: "wrong_store" }, 400);
    }
    // The source must be a till of THIS store (retired tills are fine: rescuing a dead till is the point).
    const { data: source } = await supabaseAdmin.from("pos_devices").select("id, code, name, retired_at").eq("id", body.device_id).eq("store_id", storeId).maybeSingle();
    if (!source) return c.json({ error: "This rescue file comes from a till this store does not know.", code: "unknown_device" }, 400);
    let uploaderId: string | null = null;
    if (body.uploader_device_id) {
      const { data: up } = await supabaseAdmin.from("pos_devices").select("id").eq("id", body.uploader_device_id).eq("store_id", storeId).maybeSingle();
      uploaderId = up?.id ?? null;
    }

    const serverNow = new Date();
    const results = await runOpsOrEnded(body.ops, {
      handlers: SYNC_HANDLERS,
      ctx: { storeId, deviceId: source.id, actorUserId: c.get("userId"), ...apiCallContext(c.req.header("Authorization"), storeId, source.id, { staffId: staff?.id ?? null, staffRole: staff?.role ?? null, staffPermissions: staff?.permissions ?? null }) },
      serverNow,
      deviceNow: rescueDeviceNow(serverNow, body.clock_skew_ms),
      resolveStaff: staffResolver(storeId, staff ? { id: staff.id, role: staff.role, permissions: staff.permissions ?? null } : null, undefined, { rescue: true }),
      ...opStore(storeId, source.id, c.get("userId"), uploaderId),
    });
    if (!results) return c.json(ENDED, 401);
    const summary = summarize(results);
    const { error: logErr } = await supabaseAdmin.from("pos_rescue_uploads").insert({
      store_id: storeId,
      file_id: body.file_id,
      source_device_id: source.id,
      uploaded_by_device_id: uploaderId,
      uploaded_by_user_id: c.get("userId"),
      uploaded_by_staff_id: staff?.id ?? null,
      ops: body.ops.length,
      applied: summary.applied,
      duplicates: summary.duplicate,
      review: summary.review,
      rejected: summary.rejected,
      retry: summary.retry,
    });
    if (logErr) console.error("[pos sync] rescue log", logErr.message);
    // Flagged records from a rescue are announced like any other (once an hour at most).
    if (summary.review + summary.rejected > 0) void afterRescueReview(liveSyncDeps(), { id: source.id, store_id: storeId, name: source.name }, serverNow);
    return c.json({ server_now: serverNow.toISOString(), source_device: { id: source.id, code: source.code, name: source.name, retired: !!source.retired_at }, results, summary }, 200);
  }
);

// ─── GET /pos/sync/devices ───────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/devices",
    operationId: "posSyncDevices",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    responses: { 200: json(PosSyncDevicesResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { data } = await supabaseAdmin.from("pos_devices").select(DEVICE_COLS).eq("store_id", storeId).order("code");
    return c.json({ devices: (data ?? []) as any[] }, 200);
  }
);

// ─── PATCH /pos/sync/devices/{id} ────────────────────────────────────
app.openapi(
  createRoute({
    method: "patch",
    path: "/devices/{id}",
    operationId: "posSyncDeviceUpdate",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam, body: { ...json(posSyncDeviceBody), required: true } },
    responses: { 200: json(PosSyncDeviceRow), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const patch: Record<string, unknown> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.retired !== undefined) patch.retired_at = body.retired ? new Date().toISOString() : null;
    const { data } = await supabaseAdmin.from("pos_devices").update(patch).eq("id", id).eq("store_id", storeId).select(DEVICE_COLS).maybeSingle();
    if (!data) return c.json({ error: "Till not found" }, 404);
    return c.json(data as any, 200);
  }
);

// ─── GET /pos/sync/issues — the owner's review list ─────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/issues",
    operationId: "posSyncIssues",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { query: posSyncIssuesQuery },
    responses: { 200: json(PosSyncIssuesResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { status, limit } = c.req.valid("query");
    let q = supabaseAdmin.from("pos_sync_issues").select(ISSUE_SELECT).eq("store_id", storeId);
    q = status === "open" ? q.is("resolved_at", null) : q.not("resolved_at", "is", null);
    const [{ data }, open] = await Promise.all([
      q.order("created_at", { ascending: false }).limit(limit),
      supabaseAdmin.from("pos_sync_issues").select("id", { count: "exact", head: true }).eq("store_id", storeId).is("resolved_at", null).neq("severity", "info"),
    ]);
    return c.json({ issues: (data ?? []).map(toSyncIssue), open_count: open.count ?? 0 }, 200);
  }
);

// ─── POST /pos/sync/issues/{id}/resolve — "I have checked this" ─────
app.openapi(
  createRoute({
    method: "post",
    path: "/issues/{id}/resolve",
    operationId: "posSyncIssueResolve",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const { id } = c.req.valid("param");
    const { data } = await supabaseAdmin
      .from("pos_sync_issues")
      .update({ resolved_at: new Date().toISOString(), resolved_by_staff_id: staff?.id ?? null, resolved_by_user_id: c.get("userId") })
      .eq("id", id)
      .eq("store_id", storeId)
      .is("resolved_at", null)
      .select("id")
      .maybeSingle();
    if (!data) return c.json({ error: "Not found, or already checked" }, 404);
    return c.json({ success: true }, 200);
  }
);

// ─── POST /pos/sync/issues/{id}/keep-mine — apply the values the till typed over the server's ─────
app.openapi(
  createRoute({
    method: "post",
    path: "/issues/{id}/keep-mine",
    operationId: "posSyncIssueKeepMine",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam },
    responses: { 200: json(PosSyncKeepMineResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const { id } = c.req.valid("param");
    const { data: issue } = await supabaseAdmin.from("pos_sync_issues").select("id, kind, details, resolved_at").eq("id", id).eq("store_id", storeId).maybeSingle();
    if (!issue) return c.json({ error: "Not found" }, 404);
    const mine = mineFromIssue(issue as { kind: string; resolved_at: string | null; details: Record<string, unknown> | null });
    if (!mine.ok) return c.json({ error: mine.error }, 400);
    const done = mine.entity === "product" ? await keepMineProduct(storeId, c.get("userId"), mine.entityId, mine.values) : await keepMineSupplier(storeId, mine.entityId, mine.values);
    if (!done.ok) return c.json({ error: done.error }, 400);
    await supabaseAdmin
      .from("pos_sync_issues")
      .update({ resolved_at: new Date().toISOString(), resolved_by_staff_id: staff?.id ?? null, resolved_by_user_id: c.get("userId") })
      .eq("id", id)
      .is("resolved_at", null);
    return c.json({ success: true }, 200);
  }
);

export default app;
