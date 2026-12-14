import { claimCoupon, linkCoupon, releaseCoupon } from "../../lib/coupons";
import { scheduleError } from "../../lib/courier";
import { buildRideDetails, RIDE_STORE_NAME, rideItems } from "../../lib/ride";
import { rideDuration, rideFare, rideKm, rideMaxKm, rideRouteError, type RideVehicle } from "../../lib/ride-pricing";
import { fareCharges, placeColumns, rideFareConfig, tripExtras } from "../../lib/pricing/fare-config";
import { withoutOffer } from "../../lib/rider-offer";
import { supabaseAdmin } from "../../lib/supabase";
import { requireRole } from "../../middleware/auth";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import { createRideRequestSchema, RideRequestResponse } from "../../validators/ride";
import { pushNewOffer } from "../../lib/offer-push";
import { priceRideCoupon } from "./shared";
import { discardUnpaidOrders, holdOrderPayments, planOrderPayment } from "../../lib/order-payments";
import { OrderPaymentError } from "../../validators/order-payments";
import { z } from "@hono/zod-openapi";

const app = router();

// ─── POST /ride/requests — request a ride ────────────────────────────
// One `ride` order in `searching`, priced here — never by the client. Riders
// with a motorcycle (a woman's, when female_rider_only) see it through
// /riders/jobs; unclaimed, it is canceled (no_rider) 10 minutes after going
// live. The passenger pays the rider in cash at the end, or with Blink Cash (payment_method +
// pin): the fare is reserved on their wallet now and charged when the ride completes.
const route = createRoute({
  method: "post",
  path: "/requests",
  operationId: "createRideRequest",
  tags: ["ride"],
  security: bearer,
  middleware: [requireRole("customer")] as const,
  request: { body: { ...json(createRideRequestSchema), required: true } },
  responses: {
    201: json(RideRequestResponse, "Created"),
    400: json(
      z.union([ErrorSchema, OrderPaymentError]),
      "Bad request, or a refused Blink Cash payment (order_payments_disabled, pin_required, pin_not_set, insufficient_funds). No ride is created"
    ),
    403: json(
      z.union([ErrorSchema, OrderPaymentError]),
      "Forbidden, or a refused Blink Cash payment (wallet_frozen, a wrong PIN with attempts_left, pin_locked with retry_after)"
    ),
    409: json(ErrorSchema, "The coupon was just used by another request"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const body = c.req.valid("json");
  const vehicle = body.vehicle_type as RideVehicle;

  const scheduleProblem = scheduleError(body.scheduled_at);
  if (scheduleProblem) return c.json({ error: scheduleProblem }, 400);

  const cfg = await rideFareConfig(body.pickup, body.destination);
  if (!cfg.enabled) return c.json({ error: "Rides aren't available at this pickup yet", code: "out_of_service_area" }, 400);
  // Any enabled ride class with a price here; the quote lists them.
  const chosen = cfg.legs.find((l) => l.cls.code === vehicle);
  if (!chosen) return c.json({ error: `vehicle_type "${vehicle}" isn't an available ride option` }, 400);
  const routeProblem = rideRouteError(body.pickup, body.destination, cfg.rates, vehicle, cfg.formula, cfg.legs);
  if (routeProblem === "too_close") {
    return c.json({ error: "Pickup and destination are too close for a ride" }, 400);
  }
  const km = rideKm(body.pickup, body.destination, cfg.formula);
  if (routeProblem === "too_far") {
    return c.json({ error: `Ride too long: ${km} km, a ride goes up to ${rideMaxKm(vehicle, cfg.rates, { classes: cfg.legs })} km` }, 400);
  }
  const fare = rideFare(vehicle, km, cfg.rates, cfg.multiplier, tripExtras(cfg, { at: body.scheduled_at, femaleRiderOnly: body.female_rider_only }));
  // On top of the fare: VAT on it and the service fee. Blink's, not the rider's.
  const charges = fareCharges(cfg, fare);

  let discount = 0;
  let couponId: string | null = null;
  if (body.coupon_code) {
    const coupon = await priceRideCoupon(user.id, body.coupon_code, fare);
    if (!coupon.ok) return c.json({ error: `Coupon not applicable: ${coupon.reason}` }, 400);
    discount = coupon.discount;
    couponId = coupon.coupon.id;
  }

  // Blink Cash: refused before anything is claimed or created (switch, PIN, wallet).
  const total = Math.max(0, fare - discount) + charges.charges;
  const plan = await planOrderPayment(user, body, total);
  if (!plan.ok) return plan.status === 403 ? c.json(plan.body, 403) : c.json(plan.body, 400);

  // The coupon is claimed first, only if still unused: two requests racing on
  // one coupon can't both get the discount. Handed back if the ride isn't created.
  if (couponId && !(await claimCoupon(couponId))) {
    return c.json({ error: "This coupon was just used — remove it and try again" }, 409);
  }

  const ride = buildRideDetails(body, { distanceKm: km, durationMinutes: rideDuration(vehicle, km, cfg.formula, chosen.cls.base_vehicle) });
  const { data, error } = await supabaseAdmin
    .from("orders")
    .insert({
      customer_id: user.id,
      store_name: RIDE_STORE_NAME,
      type: "ride",
      status: "searching",
      items: rideItems(ride),
      subtotal: 0,
      delivery_fee: fare,
      service_fee: charges.service_fee,
      vat_amount: charges.vat,
      vat_rate: charges.vat_rate,
      discount,
      total,
      payment_method: plan.method,
      coupon_id: couponId,
      pickup_address: ride.pickup.address,
      destination_address: ride.destination.address,
      pickup_lat: ride.pickup.lat,
      pickup_lng: ride.pickup.lng,
      destination_lat: ride.destination.lat,
      destination_lng: ride.destination.lng,
      vehicle_type: vehicle,
      scheduled_at: body.scheduled_at ?? null,
      ride,
      pricing_applied: cfg.appliedFor(vehicle),
      ...placeColumns(cfg.place),
    })
    .select()
    .single();
  if (error || !data) {
    if (couponId) await releaseCoupon(couponId, null);
    return c.json({ error: error?.message ?? "Couldn't request the ride" }, 400);
  }
  // Reserve the fare on the customer's wallet (re-checked under the wallet lock). A refusal removes the
  // ride and hands the coupon back.
  if (plan.method === "blink_cash") {
    const held = await holdOrderPayments([data.id]);
    if (!held.ok) {
      await discardUnpaidOrders([data.id]);
      if (couponId) await releaseCoupon(couponId, null);
      if (!held.refusal) return c.json({ error: "Could not reserve the payment, please retry" }, 400);
      return held.refusal.status === 403 ? c.json(held.refusal.body, 403) : c.json(held.refusal.body, 400);
    }
    data.payment_status = "held";
  }
  if (couponId) await linkCoupon(couponId, data.id);
  // Riders with the app in the background (the open app hears the socket).
  void pushNewOffer(data.id);

  return c.json({ order: withoutOffer(data) }, 201);
});

export default app;
