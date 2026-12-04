import { jobSpeedKmh } from "../../lib/job-eta";
import { riderFitsOrder } from "../../lib/merchant-riders";
import { averageRating } from "../../lib/order-staff";
import { getPrice, getVehicleClasses, placeContext, pricingPlace } from "../../lib/pricing";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { staffOrderRidersResponse, StaffOrderParam } from "../../validators/order-staff";
import { distanceKm, fullName, riderEligibility } from "../merchant/orders-shared";
import { opsStaff } from "./admin-shared";

const app = router();

// ─── Staff: riders who can be asked for an order ─────────────────────
// Blink riders only (staff never assign a driver of a store). The same
// eligibility as the store's list (GET /merchant/orders/{id}/riders):
// riderEligibility (online, not on a job, not answering another request) and
// the order's vehicle class. Distance is from the pickup: the store, or the
// courier / ride pickup point. Available first, then nearest; busy and offline
// riders are listed after (offline: only the 10 nearest, a rider list of
// every sleeping account is no use to a dispatcher).
const route = createRoute({
  method: "get",
  path: "/admin/{id}/riders",
  operationId: "adminListOrderRiders",
  tags: ["admin-orders"],
  security: bearer,
  middleware: [opsStaff] as const,
  request: { params: StaffOrderParam },
  responses: {
    200: json(staffOrderRidersResponse),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
  },
});

const etaMin = (km: number | null, speedKmh: number) =>
  km === null ? null : Math.max(2, Math.round((km / speedKmh) * 60));
const MAX_OFFLINE = 10;
const MAX_RIDERS = 60;

app.openapi(route, async (c) => {
  const { id } = c.req.valid("param");

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("id, type, store_id, vehicle_type, checkout_id, pickup_lat, pickup_lng")
    .eq("id", id)
    .maybeSingle();
  if (!order) return c.json({ error: "Order not found" }, 404);

  let lat = order.pickup_lat as number | null;
  let lng = order.pickup_lng as number | null;
  if (order.store_id) {
    const { data: store } = await supabaseAdmin
      .from("stores")
      .select("latitude, longitude")
      .eq("id", order.store_id)
      .maybeSingle();
    if (store?.latitude != null && store.longitude != null) {
      lat = store.latitude as number;
      lng = store.longitude as number;
    }
  }

  const jobVehicles = order.checkout_id
    ? await supabaseAdmin
        .from("orders")
        .select("vehicle_type")
        .eq("checkout_id", order.checkout_id)
        .then((r) => (r.data ?? []).map((m) => (m.vehicle_type as string | null) ?? null))
    : [(order.vehicle_type as string | null) ?? null];

  const [classes, place, { data: riderUsers }, { data: profiles }] = await Promise.all([
    getVehicleClasses(),
    lat != null && lng != null ? pricingPlace({ lat: Number(lat), lng: Number(lng) }) : null,
    supabaseAdmin.from("users").select("id, first_name, last_name, profile_picture").eq("role", "rider"),
    supabaseAdmin.from("rider_profiles").select("user_id, vehicle_type, vehicle_class, latitude, longitude"),
  ]);
  const formula = (await getPrice("fare_formula", { service: "merchant", ...(place ? placeContext(place) : { wilaya: null }) })).value;
  const profileByUser = new Map((profiles ?? []).map((p) => [p.user_id as string, p]));

  const fitting = (riderUsers ?? []).filter((r) => riderFitsOrder(jobVehicles, profileByUser.get(r.id), classes));
  const eligibility = await riderEligibility(
    fitting.map((r) => r.id as string),
    { orderId: id }
  );

  const rows = fitting.map((r) => {
    const p = profileByUser.get(r.id);
    const km =
      lat != null && lng != null && p?.latitude != null && p.longitude != null
        ? Math.round(distanceKm(Number(lat), Number(lng), p.latitude as number, p.longitude as number) * 10) / 10
        : null;
    const e = eligibility.get(r.id as string);
    return {
      id: r.id as string,
      name: fullName(r) ?? "Blink rider",
      photo_url: (r.profile_picture as string | null) ?? null,
      rating: null as number | null,
      distance_km: km,
      eta_min: etaMin(km, jobSpeedKmh(formula, p?.vehicle_type, classes)),
      availability: e?.availability ?? ("offline" as const),
      requested: !!e?.requestedHere,
      declined: !!e?.declined,
    };
  });

  const rank = { available: 0, busy: 1, offline: 2 } as const;
  rows.sort((a, b) => {
    if (a.availability !== b.availability) return rank[a.availability] - rank[b.availability];
    if (a.distance_km !== null && b.distance_km !== null) return a.distance_km - b.distance_km;
    if (a.distance_km !== null) return -1;
    if (b.distance_km !== null) return 1;
    return a.name.localeCompare(b.name);
  });
  const live = rows.filter((r) => r.availability !== "offline");
  const offline = rows.filter((r) => r.availability === "offline").slice(0, MAX_OFFLINE);
  const riders = [...live, ...offline].slice(0, MAX_RIDERS);

  // Average customer rating per listed rider (one SQL aggregate; null when the
  // function isn't there yet or the rider has no rated order).
  const { data: ratings } = await supabaseAdmin.rpc("admin_rider_ratings", { p_ids: riders.map((r) => r.id) });
  const byRider = new Map(((ratings ?? []) as { rider_id: string; rating: number | string }[]).map((r) => [r.rider_id, Number(r.rating)]));
  for (const r of riders) r.rating = averageRating([byRider.get(r.id)]);

  return c.json({ riders }, 200);
});

export default app;
