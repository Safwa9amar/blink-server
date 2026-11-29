// GET /pos/sales/packs — the packs the till can sell: active packs of this
// store, priced by src/lib/pack-pricing.ts (the SAME price online customers
// pay), with how many the current stock can cover. Sellable = status 'active'
// and every content product visible online (loadVisiblePacks, the online rule).
import { maxSellablePacks } from "../../../lib/pos-sales";
import { loadVisiblePacks } from "../../../lib/store-packs";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosSaleError, PosSellablePacksResponse } from "../../../validators/pos-sales";

const app = router();

app.openapi(
  createRoute({
    method: "get",
    path: "/packs",
    operationId: "posListSellablePacks",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier")] as const,
    responses: {
      200: json(PosSellablePacksResponse),
      400: json(PosSaleError, "Packs could not be loaded"),
      401: errorResponses[401],
      403: errorResponses[403],
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    try {
      const packs = await loadVisiblePacks(storeId);
      const ids = [...new Set(packs.flatMap((p) => p.items.map((i) => i.product_id)))];
      const stock = new Map<string, number>();
      if (ids.length) {
        const { data, error } = await supabaseAdmin.from("store_products").select("id, stock").eq("store_id", storeId).in("id", ids);
        if (error) throw new Error(error.message);
        for (const r of data ?? []) stock.set(r.id as string, Number(r.stock ?? 0));
      }
      return c.json(
        {
          packs: packs.map((p) => ({
            id: p.id,
            name: p.name,
            description: p.description,
            image: p.image,
            price: p.price,
            original_price: p.original_price,
            savings: p.savings,
            discount_percent: p.discount_percent,
            item_count: p.item_count,
            max_sellable: maxSellablePacks(p.items, stock),
            items: p.items.map((i) => ({
              product_id: i.product_id,
              name: i.name,
              image: i.image,
              unit_price: i.unit_price,
              quantity: i.quantity,
              free_qty: i.free_qty,
              stock: stock.get(i.product_id) ?? 0,
            })),
          })),
        },
        200
      );
    } catch (e) {
      console.error("[pos packs]", e instanceof Error ? e.message : e);
      return c.json({ error: "Could not load packs.", code: "packs_failed" }, 400);
    }
  }
);

export default app;
