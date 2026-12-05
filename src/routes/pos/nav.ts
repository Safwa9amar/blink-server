// GET /pos/nav — everything the POS sidebar shows live, in one round trip:
// the store's open/closed state and the counters on its areas.
import { countLowStock, isPendingMerchantOrder, navCountVisibility, OPEN_ORDER_STATUSES } from "../../lib/pos-nav";
import { flexyEnabled } from "../../lib/flexy-orders";
import { storeOpenState } from "../../lib/store-categories";
import { supabaseAdmin } from "../../lib/supabase";
import { getPos } from "../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { PosNavResponse } from "../../validators/pos-nav";

const app = router();

const route = createRoute({
  method: "get",
  path: "/nav",
  operationId: "posNav",
  tags: ["pos"],
  security: bearer,
  responses: { 200: json(PosNavResponse), 401: errorResponses[401] },
});

const headCount = (r: { count: number | null }) => r.count ?? 0;

app.openapi(route, async (c) => {
  const { storeId, staff } = getPos(c);
  const show = navCountVisibility(staff?.role ?? null);
  const [store, orders, products, packs, customers, repairs, review] = await Promise.all([
    supabaseAdmin.from("stores").select("hours, is_open, manual_override, city, wilaya").eq("id", storeId).maybeSingle(),
    supabaseAdmin
      .from("orders")
      .select("merchant_status")
      .eq("store_id", storeId)
      .in("status", [...OPEN_ORDER_STATUSES])
      .or("merchant_status.is.null,merchant_status.neq.rejected"),
    supabaseAdmin.from("store_products").select("stock, min_stock").eq("store_id", storeId).range(0, 9999),
    show.packs
      ? supabaseAdmin.from("store_packs").select("id", { count: "exact", head: true }).eq("store_id", storeId).eq("status", "under_review")
      : Promise.resolve(null),
    supabaseAdmin.from("pos_customers").select("id", { count: "exact", head: true }).eq("store_id", storeId).gt("balance", 0),
    show.repairs
      ? supabaseAdmin.from("pos_repair_jobs").select("id", { count: "exact", head: true }).eq("store_id", storeId).eq("status", "READY")
      : Promise.resolve(null),
    // Owner and manager only (same audience as show.packs); cashier / repair never see the review count.
    show.packs
      ? supabaseAdmin.from("pos_sync_issues").select("id", { count: "exact", head: true }).eq("store_id", storeId).is("resolved_at", null).neq("severity", "info")
      : Promise.resolve(null),
  ]);

  const row = (store.data ?? {}) as Record<string, any>;
  const open = store.data ? storeOpenState(row as any) : { is_open: false, next_open_at: null };
  return c.json(
    {
      store: { open: !!open.is_open, next_open_at: open.next_open_at ?? null, city: row.city ?? row.wilaya ?? null },
      counts: {
        orders_pending: (orders.data ?? []).filter((o: any) => isPendingMerchantOrder(o.merchant_status)).length,
        low_stock: countLowStock((products.data ?? []) as any[]),
        packs_in_review: packs ? headCount(packs) : null,
        customers_owing: headCount(customers),
        repairs_ready: repairs ? headCount(repairs) : null,
        sync_review: review ? headCount(review) : null,
      },
      flexy: flexyEnabled(),
    },
    200
  );
});

export default app;
