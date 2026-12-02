import { allowedStaffTransitions, isFinalStatus } from "../../lib/order-staff";
import { pickedUpPatch } from "../../lib/order-steps";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { staffStatusResponse, staffStatusSchema, StaffOrderParam } from "../../validators/order-staff";
import { logStaffAction, opsStaff, STALE, staffError } from "./admin-shared";

const app = router();

// ─── Staff: correct an order's status ────────────────────────────────
// One step along the delivery chain while a rider / driver holds the order
// (allowedStaffTransitions, src/lib/order-staff.ts). `delivered` is NOT
// available: it is the rider's advance (trip completed, Blink Cash commission,
// referral), which a staff write can't replay safely; a staff order that is
// really done is closed by the rider, or canceled. Moving to on_the_way uses
// the rider's patch (picked_up_at, store order marked ready).
// 400 transition_not_allowed (details: allowed). 409: final, stale.
const route = createRoute({
  method: "post",
  path: "/admin/{id}/status",
  operationId: "adminChangeOrderStatus",
  tags: ["admin-orders"],
  security: bearer,
  middleware: [opsStaff] as const,
  request: { params: StaffOrderParam, body: { ...json(staffStatusSchema), required: true } },
  responses: {
    200: json(staffStatusResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: staffError("final (the order is over) or stale (it changed)"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("id, type, status, merchant_status, rider_id, store_driver_id, checkout_id")
    .eq("id", id)
    .maybeSingle();
  if (!order) return c.json({ error: "Order not found" }, 404);
  if (isFinalStatus(order.status)) return c.json({ error: "The order is already over", code: "final" }, 409);
  if (order.status !== body.expected_status) return c.json({ ...STALE }, 409);

  const allowed = allowedStaffTransitions(order);
  if (!allowed.includes(body.status)) {
    return c.json(
      {
        error:
          body.status === "delivered"
            ? "Delivery is completed by the rider in the app"
            : `Can't move an order from ${order.status} to ${body.status}`,
        code: "transition_not_allowed",
        details: allowed.map((s) => ({ path: "status", message: s })),
      },
      400
    );
  }

  const now = new Date().toISOString();
  const patch = body.status === "on_the_way" ? pickedUpPatch(order, now) : { status: body.status };
  let write = supabaseAdmin.from("orders").update(patch).eq("id", id).eq("status", order.status);
  write = order.rider_id ? write.eq("rider_id", order.rider_id) : write.is("rider_id", null);
  write = order.store_driver_id ? write.eq("store_driver_id", order.store_driver_id) : write.is("store_driver_id", null);
  const { data, error } = await write.select("id, status").maybeSingle();
  if (error) return c.json({ error: error.message }, 400);
  if (!data) return c.json({ ...STALE }, 409);

  await logStaffAction(id, user.id, "status", {
    reason: body.reason,
    details: { from: order.status, to: body.status },
  });
  return c.json({ ok: true as const, status: data.status as string }, 200);
});

export default app;
