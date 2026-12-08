// GET /pos/sales (filters) and GET /pos/sales/{id} (receipt). The finance/reports
// and customers domains call the list.
import { isMissingReturnsSchema, saleHasReturns, SALE_HAS_RETURNS_MESSAGE } from "../../../lib/pos-sale-returns-db";
import { parsePosDbError } from "../../../lib/pos-sales";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router, z } from "../../../openapi";
import { PosCancelSaleResponse, PosSaleDetailResponse, PosSaleError, PosSaleListResponse, posCancelSaleSchema, posListSalesSchema } from "../../../validators/pos-sales";
import { effective } from "../../../lib/pos-permissions";
import { canSeeCost, fetchAll } from "../catalog/shared";
import { loadSaleStore, loadSaleWithReturns, ownerDisplayName, SALE_SELECT, SALE_SELECT_RETURNED, toPosSale } from "./shared";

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
    // Staff without `sales_history` (a cashier, by default) only ever see the sales they rang up themselves.
    const staffId = staff && !effective(staff, "sales_history") ? staff.id : q.staff_id;
    const build = (select: string, opts?: { count?: "exact"; head?: boolean }) => {
      let query = supabaseAdmin.from("pos_sales").select(select, opts as any).eq("store_id", storeId);
      if (q.from) query = query.gte("sale_date", q.from);
      if (q.to) query = query.lt("sale_date", q.to);
      if (q.customer_id) query = query.eq("customer_id", q.customer_id);
      if (staffId) query = query.eq("staff_id", staffId);
      if (q.payment_type) query = query.eq("payment_type", q.payment_type);
      if (q.status === "active") query = query.is("cancelled_at", null);
      if (q.status === "cancelled") query = query.not("cancelled_at", "is", null);
      return query;
    };
    try {
      const load = (select: string) =>
        fetchAll<any>((f, t) => build(select).order("sale_date", { ascending: false }).order("id").range(f, t) as any, q.limit, q.offset);
      const [rows, head] = await Promise.all([
        // Before the returns migration is applied the new columns do not exist: retry without them (read as 0).
        load(SALE_SELECT_RETURNED).catch((e) => (isMissingReturnsSchema({ message: e instanceof Error ? e.message : "" }) ? load(SALE_SELECT) : Promise.reject(e))),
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
    const data = await loadSaleWithReturns(storeId, c.req.valid("param").id).catch(() => null);
    if (!data || (staff && !effective(staff, "sales_history") && (data as any).staff_id !== staff.id)) return c.json({ error: "Sale not found" }, 404);
    return c.json({ sale: toPosSale(data, { showCost: canSeeCost(c) }), store: await loadSaleStore(storeId) }, 200);
  }
);

// Cancel / refund a sale: stock back, credit debt reversed (never below 0), the cash to hand
// back recorded — one SQL function. The row is kept (audit) but leaves every figure. Owner / manager only.
app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/cancel",
    operationId: "posCancelSale",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: {
      params: z.object({ id: z.string().uuid().openapi({ param: { name: "id", in: "path" } }) }),
      body: { content: { "application/json": { schema: posCancelSaleSchema } }, required: true },
    },
    responses: {
      200: json(PosCancelSaleResponse),
      400: errorResponses[400],
      404: errorResponses[404],
      409: { description: "code: already_cancelled | has_returns (some items were already returned: return the rest instead)", content: { "application/json": { schema: PosSaleError } } },
      ...common,
    },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");
    // Cancelling restocks and refunds the WHOLE sale: after a partial return that would hand some of it back twice.
    if (await saleHasReturns(storeId, c.req.valid("param").id)) return c.json({ error: SALE_HAS_RETURNS_MESSAGE, code: "has_returns" }, 409);
    const { data, error } = await supabaseAdmin.rpc("pos_cancel_sale", {
      p_store_id: storeId,
      p_sale_id: c.req.valid("param").id,
      p_reason: body.reason,
      p_note: body.note ?? null,
      p_staff_id: staff?.id ?? null,
      p_actor_name: staff ? staff.name : ownerDisplayName(c.get("user")),
    });
    if (error) {
      const known = parsePosDbError(error.message);
      if (known?.code === "not_found") return c.json({ error: known.message }, 404);
      if (known?.code === "already_cancelled") return c.json({ error: known.message, code: known.code }, 409);
      return c.json({ error: known?.message ?? "Failed to cancel the sale." }, 400);
    }
    return c.json(data as z.infer<typeof PosCancelSaleResponse>, 200);
  }
);

export default app;
