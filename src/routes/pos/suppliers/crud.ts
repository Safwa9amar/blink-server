import { getPos } from "../../../middleware/pos-auth";
import { supabaseAdmin } from "../../../lib/supabase";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosSupplierDetailResponse,
  PosSupplierListResponse,
  PosSupplierResponse,
  posSupplierBody,
  posSupplierListQuery,
  posSupplierPatch,
} from "../../../validators/pos-suppliers";
import { gate, PO_SELECT, toTimestamp } from "./shared";

const app = router();

// Normalises a validated body into DB columns ("" → null, dates → timestamptz).
export function toColumns(b: Record<string, any>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    if (k === "contract_start_date" || k === "contract_end_date") out[k] = toTimestamp(v);
    else out[k] = v === "" ? null : v;
  }
  return out;
}

// ─── GET /pos/suppliers ──────────────────────────────────────────────
const listRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "posListSuppliers",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { query: posSupplierListQuery },
  responses: { 200: json(PosSupplierListResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(listRoute, async (c) => {
  const { q, status } = c.req.valid("query");
  let query = supabaseAdmin.from("pos_suppliers").select("*").eq("store_id", getPos(c).storeId).order("name");
  if (status) query = query.eq("status", status);
  if (q) {
    const s = q.replace(/[,()%*]/g, " ").trim();
    if (s) query = query.or(`name.ilike.%${s}%,contact_name.ilike.%${s}%,email.ilike.%${s}%,phone.ilike.%${s}%`);
  }
  const { data, error } = await query;
  if (error) return c.json({ error: "Failed to fetch suppliers" }, 400);
  return c.json({ suppliers: (data ?? []) as any[] }, 200);
});

// ─── POST /pos/suppliers ─────────────────────────────────────────────
const createSupplierRoute = createRoute({
  method: "post",
  path: "/",
  operationId: "posCreateSupplier",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { body: { ...json(posSupplierBody), required: true } },
  responses: { 201: json(PosSupplierResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(createSupplierRoute, async (c) => {
  const { data, error } = await supabaseAdmin
    .from("pos_suppliers")
    .insert({ ...toColumns(c.req.valid("json")), store_id: getPos(c).storeId })
    .select("*")
    .single();
  if (error || !data) return c.json({ error: "Failed to save supplier." }, 400);
  return c.json({ supplier: data as any }, 201);
});

// ─── GET /pos/suppliers/{id} — supplier + orders + payments + credits ─
const detailRoute = createRoute({
  method: "get",
  path: "/{id}",
  operationId: "posGetSupplier",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam },
  responses: { 200: json(PosSupplierDetailResponse), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
});
app.openapi(detailRoute, async (c) => {
  const { id } = c.req.valid("param");
  const storeId = getPos(c).storeId;
  const { data: supplier } = await supabaseAdmin.from("pos_suppliers").select("*").eq("id", id).eq("store_id", storeId).maybeSingle();
  if (!supplier) return c.json({ error: "Supplier not found or access denied." }, 404);
  const [orders, payments, credits] = await Promise.all([
    supabaseAdmin.from("pos_purchase_orders").select(PO_SELECT).eq("supplier_id", id).eq("store_id", storeId).order("order_date", { ascending: false }),
    supabaseAdmin.from("pos_supplier_payments").select("*").eq("supplier_id", id).eq("store_id", storeId).order("payment_date", { ascending: false }),
    supabaseAdmin.from("pos_supplier_credits").select("*").eq("supplier_id", id).eq("store_id", storeId).order("adjustment_date", { ascending: false }),
  ]);
  return c.json(
    {
      supplier: {
        ...(supplier as any),
        purchase_orders: (orders.data ?? []) as any[],
        payments: (payments.data ?? []) as any[],
        credits: (credits.data ?? []) as any[],
      },
    },
    200
  );
});

// ─── PATCH /pos/suppliers/{id} (also toggles status) ─────────────────
const updateRoute = createRoute({
  method: "patch",
  path: "/{id}",
  operationId: "posUpdateSupplier",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam, body: { ...json(posSupplierPatch), required: true } },
  responses: {
    200: json(PosSupplierResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
  },
});
app.openapi(updateRoute, async (c) => {
  const { id } = c.req.valid("param");
  const patch = toColumns(c.req.valid("json"));
  // Balance is SQL-function only; never writable here.
  if (Object.keys(patch).length === 0) return c.json({ error: "Nothing to update" }, 400);
  const { data, error } = await supabaseAdmin
    .from("pos_suppliers")
    .update(patch)
    .eq("id", id)
    .eq("store_id", getPos(c).storeId)
    .select("*")
    .maybeSingle();
  if (error) return c.json({ error: "Failed to save supplier." }, 400);
  if (!data) return c.json({ error: "Supplier not found or access denied." }, 404);
  return c.json({ supplier: data as any }, 200);
});

// ─── DELETE /pos/suppliers/{id} ──────────────────────────────────────
const deleteRoute = createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "posDeleteSupplier",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam },
  responses: { 200: json(OkSchema), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
});
app.openapi(deleteRoute, async (c) => {
  const { id } = c.req.valid("param");
  const { data, error } = await supabaseAdmin
    .from("pos_suppliers")
    .delete()
    .eq("id", id)
    .eq("store_id", getPos(c).storeId)
    .select("id")
    .maybeSingle();
  // 23503: purchase orders / part purchases still reference it.
  if (error) {
    return c.json(
      { error: error.code === "23503" ? "Cannot delete supplier with existing purchase orders." : "Failed to delete supplier." },
      400
    );
  }
  if (!data) return c.json({ error: "Supplier not found or access denied." }, 404);
  return c.json({ success: true }, 200);
});

export default app;
