// Stock detail, manual adjustments and batch buy prices (inventory A,
// migration 20261205160000). Stock only changes through pos_stock_change.
import { notifyLowStock } from "../../../lib/low-stock";
import { parsePosDbError } from "../../../lib/pos-sales";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router, z } from "../../../openapi";
import { PosCatalogError } from "../../../validators/pos-catalog";
import {
  PosAdjustStockResponse,
  PosBatchCostResponse,
  PosProductStock,
  posAdjustStockBody,
  posBatchCostBody,
  posStockQuery,
} from "../../../validators/pos-inventory";

const app = router();
const common = { 401: errorResponses[401], 403: errorResponses[403] } as const;
const idParam = z.object({ id: z.string().uuid().openapi({ param: { name: "id", in: "path" } }) });

const num = (v: unknown) => Number(v ?? 0);
const toMovement = (m: any, staffName: string | null = m.staff?.name ?? null) => ({
  id: m.id as string,
  qty_change: num(m.qty_change),
  qty_before: num(m.qty_before),
  qty_after: num(m.qty_after),
  reason: m.reason as string,
  sub_reason: (m.sub_reason ?? null) as string | null,
  ref_type: (m.ref_type ?? null) as string | null,
  ref_id: (m.ref_id ?? null) as string | null,
  uncosted_qty: num(m.uncosted_qty),
  unknown_cost_qty: num(m.unknown_cost_qty),
  cost_total: num(m.cost_total),
  reversed_at: (m.reversed_at ?? null) as string | null,
  note: (m.note ?? null) as string | null,
  staff_id: (m.staff_id ?? null) as string | null,
  staff_name: staffName,
  created_at: m.created_at as string,
});
const toBatch = (b: any) => ({
  id: b.id as string,
  received_qty: num(b.received_qty),
  remaining_qty: num(b.remaining_qty),
  covered_qty: num(b.covered_qty),
  unit_cost: b.unit_cost == null ? null : num(b.unit_cost),
  expiry_date: (b.expiry_date ?? null) as string | null,
  source: b.source as string,
  source_id: (b.source_id ?? null) as string | null,
  supplier_id: (b.supplier_id ?? null) as string | null,
  received_at: b.received_at as string,
});

const BATCH_COLS = "id, received_qty, remaining_qty, covered_qty, unit_cost, expiry_date, source, source_id, supplier_id, received_at";

app.openapi(
  createRoute({
    method: "get",
    path: "/products/{id}/stock",
    operationId: "posGetProductStock",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: idParam, query: posStockQuery },
    responses: { 200: json(PosProductStock), 400: json(PosCatalogError), 404: errorResponses[404], ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { id } = c.req.valid("param");
    const { reason } = c.req.valid("query");

    const { data: product } = await supabaseAdmin
      .from("store_products")
      .select("id, stock, cost_price")
      .eq("id", id)
      .eq("store_id", storeId)
      .maybeSingle();
    if (!product) return c.json({ error: "Product not found" }, 404);

    let mq = supabaseAdmin
      .from("pos_stock_movements")
      .select("*, staff:pos_staff!staff_id(name)")
      .eq("store_id", storeId)
      .eq("product_id", id)
      .order("created_at", { ascending: false })
      .limit(200);
    if (reason) mq = mq.eq("reason", reason);

    const [open, empty, moves, summary] = await Promise.all([
      supabaseAdmin
        .from("pos_stock_batches")
        .select(BATCH_COLS)
        .eq("store_id", storeId)
        .eq("product_id", id)
        .gt("remaining_qty", 0)
        .order("expiry_date", { ascending: true, nullsFirst: false })
        .order("received_at", { ascending: true }),
      supabaseAdmin
        .from("pos_stock_batches")
        .select(BATCH_COLS)
        .eq("store_id", storeId)
        .eq("product_id", id)
        .eq("remaining_qty", 0)
        .order("received_at", { ascending: false })
        .limit(20),
      mq,
      supabaseAdmin.rpc("pos_product_cost_summary", { p_store: storeId, p_ids: [id] }),
    ]);
    const err = open.error ?? empty.error ?? moves.error ?? summary.error;
    if (err) {
      console.error("[pos stock detail]", err.message);
      return c.json({ error: "Could not load the stock details." }, 400);
    }
    const s = ((summary.data ?? []) as any[])[0];
    const stock = num(product.stock);
    const lastCost = num(product.cost_price);
    return c.json(
      {
        stock,
        owed: Math.max(0, -stock),
        avg_cost: s?.avg_cost == null ? null : num(s.avg_cost),
        last_cost: lastCost > 0 ? lastCost : null,
        value_at_cost: num(s?.value_at_cost),
        unknown_qty: num(s?.unknown_qty),
        batches: [...(open.data ?? []), ...(empty.data ?? [])].map(toBatch),
        movements: (moves.data ?? []).map((m: any) => toMovement(m)),
      },
      200
    );
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/products/{id}/stock/adjust",
    operationId: "posAdjustProductStock",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: idParam, body: { ...json(posAdjustStockBody), required: true } },
    responses: {
      200: json(PosAdjustStockResponse, "Stock changed; the movement is logged with its reason"),
      400: json(PosCatalogError, "code: invalid_quantity | adjust_failed"),
      404: errorResponses[404],
      ...common,
    },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const ctx = {
      reason: body.direction === "in" ? "adjustment_in" : "adjustment_out",
      sub_reason: body.sub_reason,
      note: body.note ?? null,
      staff: staff?.id ?? null,
      actor: c.get("userId"),
      source: "adjustment",
      unit_cost: body.direction === "in" ? (body.unit_cost ?? null) : null,
      expiry: body.direction === "in" ? (body.expiry_date ?? null) : null,
    };
    const { data, error } = await supabaseAdmin.rpc("pos_stock_change", {
      p_store: storeId,
      p_product: id,
      p_delta: body.direction === "in" ? body.qty : -body.qty,
      p_ctx: ctx,
    });
    if (error || !data) {
      const known = parsePosDbError(error?.message);
      if (known?.code === "product_not_found") return c.json({ error: known.message, code: known.code }, 404);
      if (known) return c.json({ error: known.message, code: known.code }, 400);
      console.error("[pos stock adjust]", error?.message);
      return c.json({ error: "The stock could not be changed. Please try again.", code: "adjust_failed" }, 400);
    }
    const mv = data as any;
    if (body.direction === "out") await notifyLowStock(storeId, [{ productId: id, before: num(mv.qty_before) }]);
    return c.json({ stock: num(mv.qty_after), movement: toMovement(mv, staff?.name ?? null) }, 200);
  }
);

app.openapi(
  createRoute({
    method: "patch",
    path: "/stock/batches/{id}",
    operationId: "posSetBatchCost",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: idParam, body: { ...json(posBatchCostBody), required: true } },
    responses: {
      200: json(PosBatchCostResponse, "Buy price set; past sales that took units from the batch get their cost back-filled"),
      400: json(PosCatalogError, "code: invalid_cost | cost_already_set | cost_failed"),
      404: errorResponses[404],
      ...common,
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { id } = c.req.valid("param");
    const { unit_cost } = c.req.valid("json");
    const { data, error } = await supabaseAdmin.rpc("pos_stock_batch_set_cost", {
      p_store: storeId,
      p_batch: id,
      p_cost: unit_cost,
    });
    if (error || !data) {
      const known = parsePosDbError(error?.message);
      if (known?.code === "not_found") return c.json({ error: known.message, code: known.code }, 404);
      if (known) return c.json({ error: known.message, code: known.code }, 400);
      console.error("[pos batch cost]", error?.message);
      return c.json({ error: "The buy price could not be saved. Please try again.", code: "cost_failed" }, 400);
    }
    const r = data as { batch_id: string; unit_cost: number };
    return c.json({ batch_id: r.batch_id, unit_cost: num(r.unit_cost) }, 200);
  }
);

export default app;
