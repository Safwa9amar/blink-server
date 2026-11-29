import { supabaseAdmin } from "../../../lib/supabase";
import { getPos } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router, z } from "../../../openapi";
import { PosPriceHistoryResponse, PosProductOptionsResponse, posProductOptionsQuery } from "../../../validators/pos-suppliers";
import { gate } from "./shared";

const app = router();

// ─── GET /pos/suppliers/product-options?q= — light search for the PO / direct-purchase forms ─
// (Same rows the till sells: any store_products row of this store, regardless of review status.)
const optionsRoute = createRoute({
  method: "get",
  path: "/product-options",
  operationId: "posPurchaseProductOptions",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { query: posProductOptionsQuery },
  responses: { 200: json(PosProductOptionsResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(optionsRoute, async (c) => {
  const { q, limit } = c.req.valid("query");
  let query = supabaseAdmin
    .from("store_products")
    .select("id, title, barcode, stock, cost_price, price, pos_price, sale_unit, image")
    .eq("store_id", getPos(c).storeId)
    .order("title")
    .limit(limit);
  if (q) {
    const s = q.replace(/[,()%*]/g, " ").trim();
    if (s) query = query.or(`title.ilike.%${s}%,barcode.ilike.%${s}%`);
  }
  const { data, error } = await query;
  if (error) return c.json({ error: "Failed to fetch products" }, 400);
  return c.json({ products: (data ?? []) as any[] }, 200);
});

// ─── GET /pos/suppliers/price-history/{product_id} ───────────────────
const historyRoute = createRoute({
  method: "get",
  path: "/price-history/{product_id}",
  operationId: "posProductPurchasePriceHistory",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: z.object({ product_id: z.string().uuid().openapi({ param: { name: "product_id", in: "path" } }) }) },
  responses: { 200: json(PosPriceHistoryResponse), 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(historyRoute, async (c) => {
  const { data } = await supabaseAdmin
    .from("pos_purchase_price_history")
    .select("*")
    .eq("store_id", getPos(c).storeId)
    .eq("product_id", c.req.valid("param").product_id)
    .order("purchase_date", { ascending: false });
  return c.json({ history: (data ?? []) as any[] }, 200);
});

export default app;
