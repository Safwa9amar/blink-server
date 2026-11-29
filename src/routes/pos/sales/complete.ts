// POST /pos/sales — ring up a sale. One atomic SQL function (pos_complete_sale):
// prices read from the catalog, stock locked + decremented, credit balance +
// credit-limit check, receipt number. Port of safwanPos `completeSale`.
import { notifyLowStock } from "../../../lib/low-stock";
import { parsePosDbError, resolveAmountPaid, validateDueDate } from "../../../lib/pos-sales";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosCompleteSaleResponse, PosSaleError, posCompleteSaleSchema } from "../../../validators/pos-sales";
import { canSeeCost } from "../catalog/shared";
import { loadSaleStore, SALE_SELECT, toPosSale } from "./shared";

const app = router();

app.openapi(
  createRoute({
    method: "post",
    path: "/",
    operationId: "posCompleteSale",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier")] as const,
    request: { body: { ...json(posCompleteSaleSchema), required: true } },
    responses: {
      201: json(PosCompleteSaleResponse, "Sale recorded"),
      400: json(
        PosSaleError,
        "code: due_date_invalid | empty_cart | product_not_found | insufficient_stock | customer_required | customer_not_found | credit_limit | sale_failed"
      ),
      401: errorResponses[401],
      403: errorResponses[403],
    },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");

    let dueDate: string | null = null;
    if (body.payment_type === "credit" && body.due_date) {
      const d = validateDueDate(body.due_date);
      if (!d.ok) return c.json({ error: d.error, code: "due_date_invalid" }, 400);
      dueDate = d.date.toISOString();
    }

    const { data, error } = await supabaseAdmin.rpc("pos_complete_sale", {
      p_store_id: storeId,
      p_staff_id: staff?.id ?? null,
      p_actor_user_id: c.get("userId"),
      p_items: body.items,
      p_payment_type: body.payment_type,
      p_customer_id: body.payment_type === "credit" ? (body.customer_id ?? null) : null,
      p_amount_paid: body.amount_paid ?? null,
      p_discount: body.discount ?? 0,
      p_due_date: dueDate,
    });
    if (error || !data) {
      const known = parsePosDbError(error?.message);
      if (known) return c.json({ error: known.message, code: known.code }, 400);
      console.error("[pos sale]", error?.message);
      return c.json({ error: "The sale could not be saved. Please try again.", code: "sale_failed" }, 400);
    }
    const result = data as {
      sale_id: string;
      final_amount: number;
      stock_before: { product_id: string; before: number }[];
    };

    // Same low-stock alert the online order flow raises.
    await notifyLowStock(
      storeId,
      (result.stock_before ?? []).map((s) => ({ productId: s.product_id, before: Number(s.before) }))
    );

    const [{ data: row }, store] = await Promise.all([
      supabaseAdmin.from("pos_sales").select(SALE_SELECT).eq("id", result.sale_id).eq("store_id", storeId).single(),
      loadSaleStore(storeId),
    ]);
    // Change is derived for display only; it is never stored on the sale.
    const change =
      body.payment_type === "cash" && body.amount_paid !== undefined
        ? resolveAmountPaid("cash", body.amount_paid, Number(result.final_amount)).change
        : 0;
    return c.json({ sale: toPosSale(row, { showCost: canSeeCost(c) }), store, change }, 201);
  }
);

export default app;
