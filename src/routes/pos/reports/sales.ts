import { parseRangeDate } from "../../../lib/pos-reports";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosSalesHistoryResponse, posSalesHistoryQuery } from "../../../validators/pos-reports";

import { toCancellation } from "../sales/shared";

const app = router();

// ─── GET /pos/reports/sales — sales history (read-only) ──────────────
// Each sale with its lines, customer and cashier, plus the store header + invoice settings so a
// history row can be reprinted as a real receipt without a second round trip.
app.openapi(
  createRoute({
    method: "get",
    path: "/sales",
    operationId: "posSalesHistory",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { query: posSalesHistoryQuery },
    responses: { 200: json(PosSalesHistoryResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const q = c.req.valid("query");
    const from = parseRangeDate(q.date_from);
    const to = parseRangeDate(q.date_to);

    let query = supabaseAdmin
      .from("pos_sales")
      .select(
        "id, receipt_no, sale_date, total_amount, discount, payment_type, amount_paid, due_date, customer_id, staff_id," +
          " cancelled_at, cancelled_by_name, cancel_reason, cancel_note, refund_cash, refund_credit," +
          " customer:pos_customers(name, phone), cashier:pos_staff!staff_id(name)," +
          " items:pos_sale_items(id, product_id, pack_id, pack_items, product_title, quantity, price, discount, unit_cost, product:store_products(sale_unit))"
      )
      .eq("store_id", storeId)
      .order("sale_date", { ascending: false })
      .limit(2000);
    if (from) query = query.gte("sale_date", from.toISOString());
    if (to) query = query.lte("sale_date", to.toISOString());

    const [salesRes, storeRes] = await Promise.all([
      query,
      supabaseAdmin.from("stores").select("name, logo, phone, pos_settings").eq("id", storeId).maybeSingle(),
    ]);
    if (salesRes.error) return c.json({ error: salesRes.error.message }, 400);

    const sales = ((salesRes.data ?? []) as any[]).map((s) => ({
      id: s.id,
      receipt_no: s.receipt_no,
      sale_date: s.sale_date,
      total_amount: s.total_amount,
      discount: s.discount,
      payment_type: s.payment_type,
      amount_paid: s.amount_paid,
      due_date: s.due_date,
      customer_id: s.customer_id,
      customer: s.customer ?? null,
      staff_id: s.staff_id,
      cashier_name: s.cashier?.name ?? null,
      ...toCancellation(s),
      items: (s.items ?? []).map(({ product, pack_items, ...i }: any) => ({
        ...i,
        pack_items: Array.isArray(pack_items)
          ? pack_items.map((p: any) => ({ product_id: p.product_id ?? null, name: String(p.name ?? ""), quantity: Number(p.quantity ?? 0), free_qty: Number(p.free_qty ?? 0) }))
          : null,
        unit: pack_items ? "pack" : (product?.sale_unit ?? null),
      })),
    }));
    const store = storeRes.data;
    return c.json(
      {
        sales,
        store: { name: store?.name ?? "", logo: store?.logo ?? null, phone: store?.phone ?? null },
        settings: (store?.pos_settings ?? {}) as Record<string, string>,
      },
      200
    );
  }
);

export default app;
