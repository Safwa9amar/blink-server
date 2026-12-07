// POST /pos/sales/{id}/returns — give back SOME items of a sale (partial return). One atomic SQL function
// (pos_return_sale_items, migration 20261213130000): it decides the amounts, restocks and settles the customer's
// debt; src/lib/pos-sale-returns.ts is only its documented twin. Online only (not on the api.call allowlist).
import { parsePosDbError } from "../../../lib/pos-sales";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router, z } from "../../../openapi";
import { PosReturnSaleResponse, PosSaleError, posReturnSaleSchema } from "../../../validators/pos-sales";
import { canSeeCost } from "../catalog/shared";
import { loadSaleWithReturns, ownerDisplayName, toPosSale, toSaleReturns } from "./shared";

const app = router();

app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/returns",
    operationId: "posReturnSaleItems",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: {
      params: z.object({ id: z.string().uuid().openapi({ param: { name: "id", in: "path" } }) }),
      body: { ...json(posReturnSaleSchema), required: true },
    },
    responses: {
      200: json(PosReturnSaleResponse, "The same return id was sent before: the stored return, nothing changed"),
      201: json(PosReturnSaleResponse, "Items returned: stock back (if asked), debt / cash settled"),
      400: json(PosSaleError, "code: not_found | already_cancelled | invalid_reason | invalid_line | over_return | pack_line | return_id_taken | return_failed"),
      401: errorResponses[401],
      403: errorResponses[403],
      503: json(PosSaleError, "code: returns_unavailable (the database migration is not applied yet)"),
    },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const saleId = c.req.valid("param").id;
    const body = c.req.valid("json");
    const { data, error } = await supabaseAdmin.rpc("pos_return_sale_items", {
      p_store_id: storeId,
      p_sale_id: saleId,
      p_return_id: body.id,
      p_lines: body.lines,
      p_reason: body.reason,
      p_note: body.note ?? null,
      p_restock: body.restock,
      p_staff_id: staff?.id ?? null,
      p_actor_name: staff ? staff.name : ownerDisplayName(c.get("user")),
      p_device_id: null,
    });
    if (error) {
      const known = parsePosDbError(error.message);
      if (known) return c.json({ error: known.message, code: known.code }, 400);
      if (/could not find the function|pos_return_sale_items/i.test(error.message) && /schema cache|does not exist|could not find/i.test(error.message)) {
        return c.json({ error: "Returns are not available yet. Please try again later.", code: "returns_unavailable" }, 503);
      }
      return c.json({ error: "Failed to return the items.", code: "return_failed" }, 400);
    }
    const result = data as { return_id: string; duplicate: boolean };
    const sale = await loadSaleWithReturns(storeId, saleId);
    const stored = toSaleReturns(sale?.returns).find((r) => r.id === result.return_id);
    if (!sale || !stored) return c.json({ error: "The return was recorded but could not be read back.", code: "return_failed" }, 400);
    return c.json({ return: stored, sale: toPosSale(sale, { showCost: canSeeCost(c) }) }, result.duplicate ? 200 : 201);
  }
);

export default app;
