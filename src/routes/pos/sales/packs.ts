// GET /pos/sales/packs — the packs the till can sell: active packs of this
// store sold at the till (sell_pos), priced by src/lib/pack-pricing.ts with the
// till prices and the till discount, with how many the current stock can cover.
// Sellable = status 'active' and every content product has a till price
// (loadVisiblePacks, channel "pos").
import { sellablePacks } from "../../../lib/pos-sellable-packs";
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
      return c.json({ packs: await sellablePacks(storeId) }, 200);
    } catch (e) {
      console.error("[pos packs]", e instanceof Error ? e.message : e);
      return c.json({ error: "Could not load packs.", code: "packs_failed" }, 400);
    }
  }
);

export default app;
