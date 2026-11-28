import { isLive, issueCoupon, presentCoupon, PromotionUnavailableError } from "../../lib/coupons";
import { filterVisiblePromotions, promotionAccessMap } from "../../lib/promotion-gating";
import { viewerFromContext } from "../../lib/store-access";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { CouponResponse, PromotionUnavailableResponse, redeemCouponSchema } from "../../validators/promotions";

const app = router();

// ─── Redeem a promo code → coupon ────────────────────────────────────
const route = createRoute({
  method: "post",
  path: "/redeem",
  operationId: "redeemCoupon",
  tags: ["coupons"],
  security: bearer,
  request: { body: { ...json(redeemCouponSchema), required: true } },
  responses: {
    200: json(CouponResponse, "Already redeemed"),
    201: json(CouponResponse, "Redeemed"),
    400: errorResponses[400],
    404: errorResponses[404],
    409: json(PromotionUnavailableResponse, "Sold out, budget spent or not live"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const { code } = c.req.valid("json");

  const { data: matches } = await supabaseAdmin
    .from("promotions")
    .select("*")
    .ilike("code", code)
    .eq("is_active", true);

  const live = (matches ?? []).filter(isLive);
  const access = await promotionAccessMap(live, viewerFromContext(c));
  const promotion = filterVisiblePromotions(live, access)[0];
  if (!promotion) {
    return c.json({ error: "Invalid or expired code" }, 404);
  }

  try {
    const { coupon, created } = await issueCoupon(user.id, promotion);
    if (coupon.revoked_at) {
      return c.json({ error: "This coupon was revoked", code: "not_live" as const }, 409);
    }
    return c.json({ coupon: presentCoupon(coupon) }, created ? 201 : 200);
  } catch (e) {
    if (e instanceof PromotionUnavailableError) {
      return c.json({ error: e.message, code: e.code }, 409);
    }
    return c.json({ error: (e as Error).message }, 400);
  }
});

export default app;
