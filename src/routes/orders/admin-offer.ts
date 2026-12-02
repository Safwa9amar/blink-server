import { createNotification } from "../../lib/notifications";
import { riderFitsOrder, VEHICLE_CLASS_REFUSAL } from "../../lib/merchant-riders";
import { offerBlock, staffOfferCopy } from "../../lib/order-staff";
import { getVehicleClasses } from "../../lib/pricing";
import { CLEAR_OFFER, isHeld, isLiveOffer, RIDER_OFFER_TTL_MS } from "../../lib/rider-offer";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import {
  staffOfferResponse,
  staffOfferSchema,
  staffOkResponse,
  StaffOrderParam,
} from "../../validators/order-staff";
import { riderEligibility } from "../merchant/orders-shared";
import { orderRef } from "../merchant/shared";
import { logStaffAction, opsStaff, STALE, staffError } from "./admin-shared";

const app = router();

// ─── Staff: ask a Blink rider to take an order ───────────────────────
// The same handshake as a store's request (POST /merchant/orders/{id}/assign,
// mode blink; rules in src/lib/rider-offer.ts): staff NEVER set rider_id — the
// order stays `searching` with no rider until the rider accepts (POST
// /riders/jobs/{id}/accept). The write is a compare-and-swap on the order and
// request as read, so an accept, a pool claim, another request or a status
// change in between makes it miss (409 stale).
// 400 codes: checkout (multi-store), has_rider, not_offerable, vehicle_class,
// offline, busy, own_driver. 404: rider_not_found. 409: stale, already_requested.
const offer = createRoute({
  method: "post",
  path: "/admin/{id}/offer",
  operationId: "adminOfferOrderToRider",
  tags: ["admin-orders"],
  security: bearer,
  middleware: [opsStaff] as const,
  request: { params: StaffOrderParam, body: { ...json(staffOfferSchema), required: true } },
  responses: {
    200: json(staffOfferResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: staffError("stale (the order changed) or already_requested"),
  },
});

app.openapi(offer, async (c) => {
  const user = c.get("user");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select(
      "id, type, store_id, store_name, vehicle_type, status, merchant_status, rider_id, store_driver_id, customer_id, checkout_id, offered_rider_id, offered_mode, offered_at, offer_declined_at"
    )
    .eq("id", id)
    .maybeSingle();
  if (!order) return c.json({ error: "Order not found" }, 404);
  if (order.status !== body.expected_status) return c.json({ ...STALE }, 409);

  const blocked = offerBlock(order);
  if (blocked) return c.json({ error: blocked.error, code: blocked.code }, blocked.status);

  // Server clock only: offered_at drives the answer countdown on both apps.
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const target = body.rider_id;

  // A store's request to its own driver isn't staff's to override while it can still be answered.
  if (order.offered_mode === "own" && isHeld(order, now)) {
    return c.json({ error: "The store asked its own driver; withdraw that request first", code: "own_driver" }, 400);
  }

  const { data: rider } = await supabaseAdmin.from("users").select("id").eq("id", target).eq("role", "rider").maybeSingle();
  if (!rider) return c.json({ error: "Rider not found", code: "rider_not_found" }, 404);

  const [classes, { data: targetProfile }] = await Promise.all([
    getVehicleClasses(),
    supabaseAdmin.from("rider_profiles").select("vehicle_type, vehicle_class").eq("user_id", target).maybeSingle(),
  ]);
  if (!riderFitsOrder([order.vehicle_type ?? null], targetProfile, classes)) {
    return c.json({ ...VEHICLE_CLASS_REFUSAL }, 400);
  }

  if (order.offered_rider_id === target && isLiveOffer(order, now) && order.offered_mode === "blink") {
    return c.json({ error: "Already waiting for this rider to answer", code: "already_requested" }, 409);
  }
  const unavailable = (availability: "busy" | "offline") =>
    c.json(
      {
        error: availability === "offline" ? "This rider is offline in the Blink app" : "This rider is busy right now",
        code: availability,
      },
      400
    );
  // A rider who declined this order earlier may still be asked again explicitly.
  const availability = (await riderEligibility([target], { orderId: id, now })).get(target)?.availability;
  if (availability === "offline" || availability === "busy") return unavailable(availability);

  // Compare-and-swap on what was read.
  let q = supabaseAdmin
    .from("orders")
    .update({
      offered_rider_id: target,
      offered_driver_id: null,
      offered_mode: "blink",
      offered_at: nowIso,
      offer_declined_at: null,
      ...(order.status === "processing" ? { status: "searching" } : {}),
    })
    .eq("id", id)
    .is("rider_id", null)
    .is("store_driver_id", null)
    .eq("status", order.status);
  if (order.type === "merchant") q = q.in("merchant_status", ["accepted", "ready"]);
  q = order.offered_rider_id ? q.eq("offered_rider_id", order.offered_rider_id) : q.is("offered_rider_id", null);
  q = order.offered_at ? q.eq("offered_at", order.offered_at) : q.is("offered_at", null);
  const { data: row, error } = await q.select("id").maybeSingle();
  if (error) return c.json({ error: error.message }, 400);
  if (!row) return c.json({ ...STALE }, 409);

  // The check above and the write aren't atomic: a rider who went offline or
  // took a job in between released their requests before this one existed, so
  // it would hold the order unseen for TTL + grace. Check again and end it the
  // way releaseRiderRequests would (declined).
  const after = (await riderEligibility([target], { orderId: id, now })).get(target)?.availability;
  if (after === "offline" || after === "busy") {
    const { data: ended } = await supabaseAdmin
      .from("orders")
      .update({ offer_declined_at: new Date().toISOString() })
      .eq("id", id)
      .eq("offered_rider_id", target)
      .eq("offered_at", nowIso)
      .is("rider_id", null)
      .eq("status", "searching")
      .is("offer_declined_at", null)
      .select("id")
      .maybeSingle();
    // No row: the request was answered or replaced meanwhile.
    return ended ? unavailable(after) : c.json({ ...STALE }, 409);
  }

  await logStaffAction(id, user.id, "offer", { details: { rider_id: target, expected_status: body.expected_status } });

  const copy = staffOfferCopy(order.store_name, orderRef(id));
  await createNotification({
    userId: target,
    role: "rider",
    type: "order",
    ...copy.en,
    contentFr: copy.fr,
    contentAr: copy.ar,
    href: "/(rider)",
  }).catch(() => null);

  return c.json({ ok: true as const, expires_at: new Date(now + RIDER_OFFER_TTL_MS).toISOString() }, 200);
});

// ─── Staff: withdraw the request ─────────────────────────────────────
// Clears the request (pending, declined or expired) while no rider holds the
// order. 409 stale when there is none to withdraw or the rider answered
// meanwhile. A multi-store checkout's request is the store owner's: 400 checkout.
const withdraw = createRoute({
  method: "delete",
  path: "/admin/{id}/offer",
  operationId: "adminWithdrawOrderOffer",
  tags: ["admin-orders"],
  security: bearer,
  middleware: [opsStaff] as const,
  request: { params: StaffOrderParam },
  responses: {
    200: json(staffOkResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: staffError("stale: no request to withdraw, or the rider already answered"),
  },
});

app.openapi(withdraw, async (c) => {
  const user = c.get("user");
  const { id } = c.req.valid("param");

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("id, checkout_id, offered_rider_id, offered_at")
    .eq("id", id)
    .maybeSingle();
  if (!order) return c.json({ error: "Order not found" }, 404);
  if (order.checkout_id) {
    return c.json({ error: "A multi-store order's request is withdrawn by its stores", code: "checkout" }, 400);
  }
  if (!order.offered_rider_id || !order.offered_at) return c.json({ ...STALE }, 409);

  const { data: row, error } = await supabaseAdmin
    .from("orders")
    .update(CLEAR_OFFER)
    .eq("id", id)
    .is("rider_id", null)
    .eq("status", "searching")
    .eq("offered_rider_id", order.offered_rider_id)
    .eq("offered_at", order.offered_at)
    .select("id")
    .maybeSingle();
  if (error) return c.json({ error: error.message }, 400);
  if (!row) return c.json({ ...STALE }, 409);

  await logStaffAction(id, user.id, "offer_withdraw", { details: { rider_id: order.offered_rider_id } });
  return c.json({ ok: true as const }, 200);
});

export default app;
