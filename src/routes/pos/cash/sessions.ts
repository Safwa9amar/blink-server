import {
  difference,
  isMissingTable,
  isUniqueViolation,
  MOVEMENT_COLUMNS,
  movementTotals,
  normalizeSummary,
  round2,
  SESSION_COLUMNS,
  toMovement,
  toSession,
  type CashMovementRow,
  type CashSessionRow,
} from "../../../lib/pos-cash";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../../openapi";
import {
  PosCashCurrent,
  PosCashError,
  PosCashSessionDetail,
  PosCashSessionList,
  PosCashSessionResponse,
  posCashCloseBody,
  posCashCurrentQuery,
  posCashListQuery,
  posCashOpenBody,
} from "../../../validators/pos-cash";
import { actorName, NOT_READY, notReady } from "./shared";

const app = router();
const WRITERS = ["manager", "cashier"] as const;
const iso = (v: string) => new Date(v).toISOString();
const asSession = (r: unknown) => toSession(r as CashSessionRow);

// ─── POST /pos/cash/sessions (open the drawer) ───────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/sessions",
    operationId: "posOpenCashSession",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole(...WRITERS)] as const,
    request: { body: { ...json(posCashOpenBody), required: true } },
    responses: {
      200: json(PosCashSessionResponse, "The same session id again: the stored session, unchanged"),
      201: json(PosCashSessionResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      409: json(PosCashError, "session_open: another session is already open on this till (it is returned)"),
      503: json(PosCashError, "not_ready: the cash tables are not created yet"),
    },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");
    const deviceId = body.device_id ?? null;

    const findById = () => supabaseAdmin.from("pos_cash_sessions").select(SESSION_COLUMNS).eq("id", body.id).eq("store_id", storeId).maybeSingle();
    const findOpen = () => {
      const q = supabaseAdmin.from("pos_cash_sessions").select(SESSION_COLUMNS).eq("store_id", storeId).is("closed_at", null);
      return (deviceId ? q.eq("device_id", deviceId) : q.is("device_id", null)).order("opened_at", { ascending: false }).limit(1).maybeSingle();
    };

    const { data, error } = await supabaseAdmin
      .from("pos_cash_sessions")
      .insert({
        id: body.id,
        store_id: storeId,
        device_id: deviceId,
        opened_at: iso(body.opened_at),
        opened_by_staff_id: staff?.id ?? null,
        opened_by_name: actorName(c),
        opening_float: round2(body.opening_float),
        open_note: body.note ? body.note : null,
      })
      .select(SESSION_COLUMNS)
      .single();
    if (!error && data) return c.json({ session: asSession(data) }, 201);
    if (isMissingTable(error)) return c.json(notReady, NOT_READY);
    if (isUniqueViolation(error)) {
      // Either this very session was already sent (primary key) or the till has another one open (partial index).
      // Telling them apart by what is stored, not by the violation's text: the id decides.
      const { data: same } = await findById();
      if (same) return c.json({ session: asSession(same) }, 200);
      const { data: open } = await findOpen();
      if (open) return c.json({ error: "A cash drawer is already open on this till.", code: "session_open", session: asSession(open) }, 409);
      return c.json({ error: "That session id is already used.", code: "id_conflict" }, 400);
    }
    return c.json({ error: error?.message ?? "Failed to open the cash drawer." }, 400);
  }
);

// ─── POST /pos/cash/sessions/{id}/close ──────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/sessions/{id}/close",
    operationId: "posCloseCashSession",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole(...WRITERS)] as const,
    request: { params: IdParam, body: { ...json(posCashCloseBody), required: true } },
    responses: {
      200: json(PosCashSessionResponse, "The closed session (already closed: the stored one, unchanged)"),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: json(PosCashError, "session_not_found"),
      503: json(PosCashError, "not_ready: the cash tables are not created yet"),
    },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const summary = normalizeSummary(body.summary);
    if (!summary) return c.json({ error: "The drawer summary is not valid.", code: "invalid_summary" }, 400);
    const expected = round2(body.expected_cash);

    // Only an open row is updated: a second close (or a replay) changes nothing and answers with what is stored.
    const { data, error } = await supabaseAdmin
      .from("pos_cash_sessions")
      .update({
        closed_at: iso(body.closed_at),
        closed_by_staff_id: staff?.id ?? null,
        closed_by_name: actorName(c),
        counted_cash: round2(body.counted_cash),
        expected_cash: expected,
        difference: difference(body.counted_cash, expected),
        summary,
        close_note: body.note ? body.note : null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .eq("store_id", storeId)
      .is("closed_at", null)
      .select(SESSION_COLUMNS);
    if (error) return isMissingTable(error) ? c.json(notReady, NOT_READY) : c.json({ error: error.message }, 400);
    if (data?.length) return c.json({ session: asSession(data[0]) }, 200);

    const { data: existing, error: rErr } = await supabaseAdmin
      .from("pos_cash_sessions")
      .select(SESSION_COLUMNS)
      .eq("id", id)
      .eq("store_id", storeId)
      .maybeSingle();
    if (rErr) return c.json({ error: rErr.message }, 400);
    if (!existing) return c.json({ error: "Cash session not found.", code: "session_not_found" }, 404);
    return c.json({ session: asSession(existing) }, 200);
  }
);

// ─── GET /pos/cash/sessions/current?device_id= (registered before /{id}) ─
app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/current",
    operationId: "posGetCurrentCashSession",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole(...WRITERS)] as const,
    request: { query: posCashCurrentQuery },
    responses: { 200: json(PosCashCurrent), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { device_id } = c.req.valid("query");
    const q = supabaseAdmin.from("pos_cash_sessions").select(SESSION_COLUMNS).eq("store_id", storeId).is("closed_at", null);
    const { data, error } = await (device_id ? q.eq("device_id", device_id) : q.is("device_id", null))
      .order("opened_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return isMissingTable(error) ? c.json({ session: null, movements: [] }, 200) : c.json({ error: error.message }, 400);
    if (!data) return c.json({ session: null, movements: [] }, 200);
    const { data: moves, error: mErr } = await supabaseAdmin
      .from("pos_cash_movements")
      .select(MOVEMENT_COLUMNS)
      .eq("session_id", data.id)
      .eq("store_id", storeId)
      .order("created_at", { ascending: true });
    if (mErr) return c.json({ error: mErr.message }, 400);
    return c.json({ session: asSession(data), movements: (moves ?? []).map((m) => toMovement(m as unknown as CashMovementRow)) }, 200);
  }
);

// ─── GET /pos/cash/sessions?limit=&before= (history) ─────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/sessions",
    operationId: "posListCashSessions",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { query: posCashListQuery },
    responses: { 200: json(PosCashSessionList), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { limit, before } = c.req.valid("query");
    let q = supabaseAdmin.from("pos_cash_sessions").select(SESSION_COLUMNS).eq("store_id", storeId);
    if (before) q = q.lt("opened_at", iso(before));
    const { data, error } = await q.order("opened_at", { ascending: false }).limit(limit);
    if (error) return isMissingTable(error) ? c.json({ sessions: [] }, 200) : c.json({ error: error.message }, 400);
    const rows = data ?? [];
    if (!rows.length) return c.json({ sessions: [] }, 200);
    const { data: moves, error: mErr } = await supabaseAdmin
      .from("pos_cash_movements")
      .select("session_id, kind, amount")
      .eq("store_id", storeId)
      .in(
        "session_id",
        rows.map((r) => r.id as string)
      );
    if (mErr) return c.json({ error: mErr.message }, 400);
    const bySession = new Map<string, { kind: string; amount: number }[]>();
    for (const m of moves ?? []) {
      const list = bySession.get(m.session_id as string) ?? [];
      list.push({ kind: m.kind as string, amount: Number(m.amount) });
      bySession.set(m.session_id as string, list);
    }
    return c.json({ sessions: rows.map((r) => ({ ...asSession(r), ...movementTotals(bySession.get(r.id as string) ?? []) })) }, 200);
  }
);

// ─── GET /pos/cash/sessions/{id} ─────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/{id}",
    operationId: "posGetCashSession",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam },
    responses: {
      200: json(PosCashSessionDetail),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: json(PosCashError, "session_not_found"),
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { id } = c.req.valid("param");
    const { data, error } = await supabaseAdmin.from("pos_cash_sessions").select(SESSION_COLUMNS).eq("id", id).eq("store_id", storeId).maybeSingle();
    if (error && !isMissingTable(error)) return c.json({ error: error.message }, 400);
    if (error || !data) return c.json({ error: "Cash session not found.", code: "session_not_found" }, 404);
    const { data: moves, error: mErr } = await supabaseAdmin
      .from("pos_cash_movements")
      .select(MOVEMENT_COLUMNS)
      .eq("session_id", id)
      .eq("store_id", storeId)
      .order("created_at", { ascending: true });
    if (mErr) return c.json({ error: mErr.message }, 400);
    return c.json({ session: asSession(data), movements: (moves ?? []).map((m) => toMovement(m as unknown as CashMovementRow)) }, 200);
  }
);

export default app;
