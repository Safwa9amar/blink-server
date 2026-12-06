import { createOnce, IDEMPOTENCY_CONFLICT, idempotencyKey } from "../../../lib/pos-idempotency";
import { trustedIdempotencyHeader } from "../../../lib/pos-replay-trust";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import { PosReportList, PosReportResponse, posSaveReportBody } from "../../../validators/pos-reports";

const app = router();
const COLUMNS = "id, title, content, created_at";

// ─── GET /pos/reports/history — saved AI reports ─────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/history",
    operationId: "posListReports",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    responses: { 200: json(PosReportList), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { data, error } = await supabaseAdmin
      .from("pos_reports")
      .select(COLUMNS)
      .eq("store_id", getPos(c).storeId)
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ reports: data ?? [] }, 200);
  }
);

// ─── POST /pos/reports/history — save a (sanitised) generated report ──
app.openapi(
  createRoute({
    method: "post",
    path: "/history",
    operationId: "posSaveReport",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { body: { ...json(posSaveReportBody), required: true } },
    responses: { 201: json(PosReportResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");
    // A replayed offline call carries its op id as Idempotency-Key and is saved once: the key becomes the row's id.
    const out = await createOnce({
      key: idempotencyKey(trustedIdempotencyHeader(c)),
      exists: async (id) => {
        const { data } = await supabaseAdmin.from("pos_reports").select("store_id").eq("id", id).maybeSingle();
        return data ? (data.store_id === storeId ? "mine" : "other") : null;
      },
      load: async (id) => (await supabaseAdmin.from("pos_reports").select(COLUMNS).eq("id", id).eq("store_id", storeId).maybeSingle()).data,
      insert: async (id) =>
        supabaseAdmin
          .from("pos_reports")
          .insert({ ...(id ? { id } : {}), store_id: storeId, title: body.title, content: body.content, staff_id: staff?.id ?? null, actor_user_id: c.get("userId") })
          .select(COLUMNS)
          .single(),
    });
    if (out.kind === "conflict") return c.json(IDEMPOTENCY_CONFLICT, 409 as any);
    if (out.kind === "error") return c.json({ error: out.message || "Failed to save report." }, 400);
    const data = out.data;
    return c.json({ report: data }, 201);
  }
);

// ─── DELETE /pos/reports/history/{id} ────────────────────────────────
app.openapi(
  createRoute({
    method: "delete",
    path: "/history/{id}",
    operationId: "posDeleteReport",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { data, error } = await supabaseAdmin
      .from("pos_reports")
      .delete()
      .eq("id", id)
      .eq("store_id", getPos(c).storeId)
      .select("id");
    if (error) return c.json({ error: error.message }, 404);
    if (!data?.length) return c.json({ error: "Report not found or access denied." }, 404);
    return c.json({ success: true }, 200);
  }
);

export default app;
