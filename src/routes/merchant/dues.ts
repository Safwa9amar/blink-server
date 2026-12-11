import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { paymentIdsByRef } from "../../lib/payments/service";
import { MerchantDuesQuery, MerchantDuesResponse } from "../../validators/merchant";
import { computeDues } from "./dues-shared";

const app = router();

// ─── Merchant: outstanding dues per store + payment history ──────────
const route = createRoute({
  method: "get",
  path: "/dues",
  operationId: "getMerchantDues",
  tags: ["merchant"],
  security: bearer,
  request: { query: MerchantDuesQuery },
  responses: {
    200: json(MerchantDuesResponse),
    401: errorResponses[401],
    403: errorResponses[403],
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const { limit, offset } = c.req.valid("query");
  const { names, ...dues } = await computeDues(user.id);

  const { data: payments, count } = await supabaseAdmin
    .from("merchant_dues_payments")
    .select("*", { count: "exact" })
    .eq("merchant_id", user.id)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limit - 1);
  // One batched lookup of the gateway payment behind each online row (the POS links its status page).
  const paymentIds = await paymentIdsByRef("merchant_dues", (payments ?? []).map((p) => p.id));

  return c.json(
    {
      ...dues,
      payments: (payments ?? []).map((p) => ({
        ...p,
        store_name: p.store_id ? names.get(p.store_id) ?? null : null,
        payment_id: paymentIds.get(p.id) ?? null,
      })),
      payments_total: count ?? (payments ?? []).length,
    },
    200
  );
});

export default app;
