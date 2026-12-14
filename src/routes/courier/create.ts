import { randomUUID } from "node:crypto";
import {
  buildCourierDetails,
  COURIER_STORE_NAME,
  courierItems,
  scheduleError,
} from "../../lib/courier";
import { courierFare, routeKm, type CourierVehicle } from "../../lib/courier-pricing";
import { courierFareConfig, fareCharges, placeColumns, tripExtras } from "../../lib/pricing/fare-config";
import { tooHeavy } from "../../lib/pricing/fare";
import { claimCoupon, linkCoupon, releaseCoupon } from "../../lib/coupons";
import { withoutOffer } from "../../lib/rider-offer";
import { supabaseAdmin } from "../../lib/supabase";
import { requireRole } from "../../middleware/auth";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import { CourierRequestResponse, createCourierRequestSchema } from "../../validators/courier";
import { pushNewOffer } from "../../lib/offer-push";
import { priceCourierCoupon } from "./shared";
import { discardUnpaidOrders, holdOrderPayments, planOrderPayment } from "../../lib/order-payments";
import { OrderPaymentError } from "../../validators/order-payments";
import { z } from "@hono/zod-openapi";

const app = router();

// ─── POST /courier/requests — request one courier per route ──────────
// Every route becomes a `courier` order in `searching` (one rider each),
// priced here — never by the client. The orders share courier_group_id
// (GET /orders?courier_group_id=…). Riders see them through /riders/jobs.
const route = createRoute({
  method: "post",
  path: "/requests",
  operationId: "createCourierRequest",
  tags: ["courier"],
  security: bearer,
  middleware: [requireRole("customer")] as const,
  request: { body: { ...json(createCourierRequestSchema), required: true } },
  responses: {
    201: json(CourierRequestResponse, "Created"),
    400: json(
      z.union([ErrorSchema, OrderPaymentError]),
      "Bad request, or a refused Blink Cash payment (order_payments_disabled, pin_required, pin_not_set, insufficient_funds). No order is created"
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
  const vehicle = body.vehicle_type as CourierVehicle;

  const scheduleProblem = scheduleError(body.scheduled_at);
  if (scheduleProblem) return c.json({ error: scheduleProblem }, 400);

  // Rates + multiplier come from the pricing config for each route's pickup wilaya.
  const priced = await Promise.all(
    body.routes.map(async (r, i) => {
      const cfg = await courierFareConfig(r.pickup, r.drop_offs[r.drop_offs.length - 1]);
      const km = routeKm(r.pickup, r.drop_offs, cfg.formula);
      const chosen = cfg.legs.find((l) => l.cls.code === vehicle);
      const weightKg = r.parcel.weight_kg ?? 0;
      const fare = chosen
        ? courierFare(vehicle, km, r.drop_offs.length, cfg.rates, cfg.multiplier, tripExtras(cfg, { at: body.scheduled_at, weightKg }))
        : 0;
      return {
        route: r,
        km,
        cfg,
        chosen,
        maxKm: chosen?.leg.max_km ?? 0,
        tooHeavy: chosen ? tooHeavy(chosen.leg, weightKg) : false,
        fare,
        // On top of the fare: VAT on it, and the service fee once per request (first route). Blink's, not the rider's.
        charges: fareCharges(cfg, fare, i === 0),
        applied: cfg.appliedFor(vehicle),
      };
    })
  );
  const outside = priced.findIndex((p) => !p.cfg.enabled);
  if (outside !== -1) {
    return c.json(
      { error: `Courier ${outside + 1}'s pickup is outside our service area`, code: "out_of_service_area" },
      400
    );
  }
  // Any enabled courier class priced on every route; the quote lists them.
  const unpriced = priced.findIndex((p) => !p.chosen);
  if (unpriced !== -1) return c.json({ error: `vehicle_type "${vehicle}" isn't an available courier option` }, 400);
  const tooLong = priced.findIndex((p) => p.km > p.maxKm);
  if (tooLong !== -1) {
    return c.json(
      {
        error: `Route too long: courier ${tooLong + 1} is ${priced[tooLong].km} km, a ${vehicle} takes up to ${priced[tooLong].maxKm} km`,
      },
      400
    );
  }

  const heavy = priced.findIndex((p) => p.tooHeavy);
  if (heavy !== -1) {
    return c.json(
      {
        error: `Parcel too heavy: courier ${heavy + 1} is ${priced[heavy].route.parcel.weight_kg} kg, a ${vehicle} takes up to ${priced[heavy].chosen!.leg.max_kg} kg`,
        code: "too_heavy",
      },
      400
    );
  }

  // The coupon is used once: on the first route.
  let discount = 0;
  let couponId: string | null = null;
  if (body.coupon_code) {
    const coupon = await priceCourierCoupon(user.id, body.coupon_code, priced[0].fare);
    if (!coupon.ok) return c.json({ error: `Coupon not applicable: ${coupon.reason}` }, 400);
    discount = coupon.discount;
    couponId = coupon.coupon.id;
  }

  // Blink Cash: every route is paid up front, so the balance must cover them all (the hold below takes
  // every route's total in ONE transaction: all routes are held or none). Refused before anything is claimed.
  const totals = priced.map((p, i) => Math.max(0, p.fare - (i === 0 ? discount : 0)) + p.charges.charges);
  const plan = await planOrderPayment(user, body, totals.reduce((n, t) => n + t, 0));
  if (!plan.ok) return plan.status === 403 ? c.json(plan.body, 403) : c.json(plan.body, 400);

  // Claimed first, only if still unused (see POST /ride/requests).
  if (couponId && !(await claimCoupon(couponId))) {
    return c.json({ error: "This coupon was just used — remove it and try again" }, 409);
  }

  const groupId = randomUUID();
  const rows = priced.map((p, i) => {
    // Blink Cash pays the whole fare from the wallet: nobody pays the rider in cash.
    const courier = buildCourierDetails(p.route, plan.method === "blink_cash" ? "sender" : body.paid_by, p.km);
    const last = courier.drop_offs[courier.drop_offs.length - 1];
    const off = i === 0 ? discount : 0;
    return {
      customer_id: user.id,
      store_name: COURIER_STORE_NAME,
      type: "courier" as const,
      status: "searching" as const,
      items: courierItems(courier),
      subtotal: 0,
      delivery_fee: p.fare,
      service_fee: p.charges.service_fee,
      vat_amount: p.charges.vat,
      vat_rate: p.charges.vat_rate,
      discount: off,
      total: totals[i],
      payment_method: plan.method,
      coupon_id: i === 0 ? couponId : null,
      pickup_address: courier.pickup.address,
      destination_address: last.address,
      pickup_lat: courier.pickup.lat,
      pickup_lng: courier.pickup.lng,
      destination_lat: last.lat,
      destination_lng: last.lng,
      vehicle_type: vehicle,
      scheduled_at: body.scheduled_at ?? null,
      courier,
      courier_group_id: groupId,
      pricing_applied: p.applied,
      ...placeColumns(p.cfg.place),
    };
  });

  // One INSERT: every route is created, or none is.
  const { data, error } = await supabaseAdmin.from("orders").insert(rows).select();
  if (error || !data?.length) {
    if (couponId) await releaseCoupon(couponId, null);
    return c.json({ error: error?.message ?? "Couldn't create the request" }, 400);
  }
  // Reserve every route's total on the customer's wallet in one transaction (re-checked under the lock).
  if (plan.method === "blink_cash") {
    const held = await holdOrderPayments(data.map((o) => o.id as string));
    if (!held.ok) {
      await discardUnpaidOrders(data.map((o) => o.id as string));
      if (couponId) await releaseCoupon(couponId, null);
      if (!held.refusal) return c.json({ error: "Could not reserve the payment, please retry" }, 400);
      return held.refusal.status === 403 ? c.json(held.refusal.body, 403) : c.json(held.refusal.body, 400);
    }
    for (const o of data) o.payment_status = "held";
  }
  if (couponId) await linkCoupon(couponId, (data.find((o) => o.coupon_id === couponId) ?? data[0]).id);

  // Riders with the app in the background (the open app hears the socket).
  for (const o of data) void pushNewOffer(o.id);

  // INSERT … RETURNING keeps the routes' order.
  return c.json({ orders: data.map((o) => withoutOffer(o)) }, 201);
});

export default app;
