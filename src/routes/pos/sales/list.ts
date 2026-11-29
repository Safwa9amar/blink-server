// GET /pos/sales (filters) and GET /pos/sales/{id} (receipt). The finance/reports
// and customers domains call the list.
import { parsePosDbError } from "../../../lib/pos-sales";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, OkSchema, router, z } from "../../../openapi";
import { PosSaleDetailResponse, PosSaleListResponse, posListSalesSchema } from "../../../validators/pos-sales";
import { canSeeCost, fetchAll } from "../catalog/shared";
import { loadSaleStore, SALE_SELECT, toPosSale } from "./shared";

const app = router();
const common = { 401: errorResponses[401], 403: errorResponses[403] } as const;

app.openapi(
  createRoute({
    method: "get",
    path: "/",
    operationId: "posListSales",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier")] as const,
    request: { query: posListSalesSchema },
    responses: { 200: json(PosSaleListResponse), 400: errorResponses[400], ...common },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const q = c.req.valid("query");
    // A cashier only ever sees the sales they rang up themselves.
    const staffId = staff?.role === "cashier" ? staff.id : q.staff_id;
    const build = (select: string, opts?: { count?: "exact"; head?: boolean }) => {
      let query = supabaseAdmin.from("pos_sales").select(select, opts as any).eq("store_id", storeId);
      if (q.from) query = query.gte("sale_date", q.from);
      if (q.to) query = query.lt("sale_date", q.to);
      if (q.customer_id) query = query.eq("customer_id", q.customer_id);
      if (staffId) query = query.eq("staff_id", staffId);
      if (q.payment_type) query = query.eq("payment_type", q.payment_type);
      return query;
    };
    try {
      const [rows, head] = await Promise.all([
        fetchAll<any>((f, t) => build(SALE_SELECT).order("sale_date", { ascending: false }).order("id").range(f, t) as any, q.limit, q.offset),
        (build("id", { count: "exact", head: true }) as any),
      ]);
      const showCost = canSeeCost(c);
      return c.json({ sales: rows.map((r) => toPosSale(r, { showCost })), total: head.count ?? rows.length }, 200);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Failed to fetch sales" }, 400);
    }
  }
);

app.openapi(
  createRoute({
    method: "get",
    path: "/{id}",
    operationId: "posGetSale",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier")] as const,
    request: { params: z.object({ id: z.string().uuid().openapi({ param: { name: "id", in: "path" } }) }) },
    responses: { 200: json(PosSaleDetailResponse), 404: errorResponses[404], ...common },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const { data } = await supabaseAdmin
      .from("pos_sales")
      .select(SALE_SELECT)
      .eq("id", c.req.valid("param").id)
      .eq("store_id", storeId)
      .maybeSingle();
    if (!data || (staff?.role === "cashier" && (data as any).staff_id !== staff.id)) return c.json({ error: "Sale not found" }, 404);
    return c.json({ sale: toPosSale(data, { showCost: canSeeCost(c) }), store: await loadSaleStore(storeId) }, 200);
  }
);

// Delete a sale: stock back, credit balance reversed — one SQL function. Owner / manager only.
app.openapi(
  createRoute({
    method: "delete",
    path: "/{id}",
    operationId: "posDeleteSale",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: z.object({ id: z.string().uuid().openapi({ param: { name: "id", in: "path" } }) }) },
    responses: { 200: json(OkSchema), 400: errorResponses[400], 404: errorResponses[404], ...common },
  }),
  async (c) => {
    const { error } = await supabaseAdmin.rpc("pos_delete_sale", {
      p_store_id: getPos(c).storeId,
      p_sale_id: c.req.valid("param").id,
    });
    if (error) {
      const known = parsePosDbError(error.message);
      if (known?.code === "not_found") return c.json({ error: known.message }, 404);
      return c.json({ error: known?.message ?? "Failed to delete sale." }, 400);
    }
    return c.json({ success: true }, 200);
  }
);

export default app;
