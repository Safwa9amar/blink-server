import { presentCoupon } from "../../lib/coupons";
import { canSeePromotion, promotionAccessMap } from "../../lib/promotion-gating";
import { viewerFromContext } from "../../lib/store-access";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { CouponListResponse } from "../../validators/promotions";

const app = router();

// ─── List my coupons ─────────────────────────────────────────────────
const route = createRoute({
  method: "get",
  path: "/",
  operationId: "listCoupons",
  tags: ["coupons"],
  security: bearer,
  responses: { 200: json(CouponListResponse), 400: errorResponses[400] },
});

app.openapi(route, async (c) => {
  const user = c.get("user");

  const { data, error } = await supabaseAdmin
    .from("customer_coupons")
    .select("*")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });

  if (error) {
    return c.json({ error: error.message }, 400);
  }

  // Coupons of a promotion tied to a private store the viewer can't see are hidden.
  const promoIds = [...new Set((data ?? []).map((r) => r.promotion_id).filter((id): id is string => !!id))];
  const { data: promos } = promoIds.length
    ? await supabaseAdmin.from("promotions").select("id, store_id").in("id", promoIds)
    : { data: [] as { id: string; store_id: string | null }[] };
  const storeOf = new Map((promos ?? []).map((p) => [p.id, p]));
  const access = await promotionAccessMap(promos ?? [], viewerFromContext(c));
  const visible = (data ?? []).filter((r) => {
    const p = r.promotion_id ? storeOf.get(r.promotion_id) : null;
    return !p || canSeePromotion(p, access);
  });

  return c.json({ coupons: visible.map(presentCoupon) }, 200);
});

export default app;
