// POS "orders" endpoints — mounted at /pos/orders (routes/pos/index.ts).
// The list / detail / accept / reject / ready calls reuse the existing /merchant/orders* endpoints
// (the POS token is accepted there, scoped to its store). Only the cheap badge count lives here.
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router, z } from "../../../openapi";

const app = router();

const PosOrdersCount = z
  .object({
    pending: z.number().int().describe("Online orders waiting for the merchant to accept or reject"),
    active: z.number().int().describe("Online orders in progress (accepted, being prepared or on the way)"),
  })
  .openapi("PosOrdersCount");

// ─── GET /pos/orders/count — badge numbers, polled by the POS header ───
const countRoute = createRoute({
  method: "get",
  path: "/count",
  operationId: "posOrdersCount",
  tags: ["pos"],
  security: bearer,
  responses: { 200: json(PosOrdersCount), 401: errorResponses[401] },
});

const OPEN = ["processing", "searching", "heading_to_store", "preparation", "pickup", "on_the_way"];

app.openapi(countRoute, async (c) => {
  const { storeId } = getPos(c);
  const { data } = await supabaseAdmin
    .from("orders")
    .select("merchant_status")
    .eq("store_id", storeId)
    .in("status", OPEN)
    .or("merchant_status.is.null,merchant_status.neq.rejected")
    .limit(500);
  const rows = data ?? [];
  const pending = rows.filter((r) => !r.merchant_status || r.merchant_status === "pending").length;
  return c.json({ pending, active: rows.length - pending }, 200);
});

export default app;
