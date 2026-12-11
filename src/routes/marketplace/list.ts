import { rankBestRated, rankTrendingStores, TRENDING_WINDOW_DAYS } from "../../lib/discovery";
import { storeDeliveryModes } from "../../lib/pricing/store-quote";
import { slugsMatching, toStorefront } from "../../lib/store-categories";
import { accessMapFor, viewerFromContext } from "../../lib/store-access";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { listStoresSchema, StoreListResponse } from "../../validators/marketplace";

const app = router();

// ─── List stores ─────────────────────────────────────────────────────
const route = createRoute({
  method: "get",
  path: "/stores",
  operationId: "listStores",
  tags: ["marketplace"],
  security: bearer,
  request: { query: listStoresSchema },
  responses: { 200: json(StoreListResponse), 400: errorResponses[400] },
});

app.openapi(route, async (c) => {
  const { category, featured, q, sort, limit } = c.req.valid("query");

  let query = supabaseAdmin
    .from("stores")
    .select("*")
    .eq("status", "active")
    .order("is_featured", { ascending: false })
    .order("rating", { ascending: false });

  // Merchant stores carry their own store type (grocery, bakery…) — match
  // every type that maps onto the requested marketplace category.
  if (category && category !== "all_stores") {
    query = query.overlaps("category_slugs", slugsMatching(category));
  }
  if (featured !== undefined) query = query.eq("is_featured", featured);
  if (q) query = query.ilike("name", `%${q}%`);

  const { data, error } = await query;

  if (error) {
    return c.json({ error: error.message }, 400);
  }

  let rows = data ?? [];
  if (sort === "trending") {
    const since = new Date(Date.now() - TRENDING_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { data: counts, error: countsError } = await supabaseAdmin.rpc("store_order_counts", { p_since: since });
    if (countsError) return c.json({ error: countsError.message }, 400);
    const orders = new Map<string, number>(
      ((counts ?? []) as { store_id: string; orders: number }[]).map((r) => [r.store_id, Number(r.orders)])
    );
    rows = rankTrendingStores(rows, orders);
  } else if (sort === "rating") {
    rows = rankBestRated(rows);
  }
  if (limit) rows = rows.slice(0, limit);

  // Private stores stay listed (locked) — each card says what the viewer may do.
  const [access, modes] = await Promise.all([
    accessMapFor(rows, viewerFromContext(c)),
    storeDeliveryModes(rows),
  ]);
  const now = new Date();
  return c.json(
    {
      stores: rows.map((s) => ({
        ...toStorefront(s, now, access.get(s.id)),
        delivery_fee_mode: modes.get(s.id) ?? ("merchant" as const),
      })),
    },
    200
  );
});

export default app;
