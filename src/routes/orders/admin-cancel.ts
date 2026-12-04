import { customerCanceledCopy, customerCancelReason, isFinalStatus, riderStaffCanceledCopy } from "../../lib/order-staff";
import { createNotification } from "../../lib/notifications";
import { CLEAR_OFFER } from "../../lib/rider-offer";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { staffCancelSchema, StaffOrderParam, staffStatusResponse } from "../../validators/order-staff";
import { orderRef } from "../merchant/shared";
import { logStaffAction, opsStaff, STALE, staffError } from "./admin-shared";
import { afterCancel } from "./cancel-effects";

const app = router();

// ─── Staff: cancel an order ──────────────────────────────────────────
// The side effects are the ones of the existing staff cancel (PATCH
// /orders/{id}/status, shared in ./cancel-effects.ts): the rider's open trip is
// closed (a multi-store checkout member cancels only itself; the shared trip
// closes once no member is left), a courier / ride coupon goes back to the
// customer when the reason is no_rider on a searching order, the rider is told.
// canceled_by is `system`, and cancel_reason is mapped onto a key the customer
// app can show (lib/order-staff customerCancelReason); the staff reason + note
// live in order_staff_actions. 409: final (already over), stale.
const route = createRoute({
  method: "post",
  path: "/admin/{id}/cancel",
  operationId: "adminCancelOrder",
  tags: ["admin-orders"],
  security: bearer,
  middleware: [opsStaff] as const,
  request: { params: StaffOrderParam, body: { ...json(staffCancelSchema), required: true } },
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
    .select("id, customer_id, rider_id, status, checkout_id, type, coupon_id")
    .eq("id", id)
    .maybeSingle();
  if (!order) return c.json({ error: "Order not found" }, 404);
  if (isFinalStatus(order.status)) {
    return c.json({ error: "The order is already over", code: "final" }, 409);
  }
  if (order.status !== body.expected_status) return c.json({ ...STALE }, 409);

  const now = new Date().toISOString();
  // Conditional on what was read: a status change or a rider accepting meanwhile misses.
  let write = supabaseAdmin
    .from("orders")
    .update({
      status: "canceled",
      canceled_at: now,
      canceled_by: "system",
      cancel_reason: customerCancelReason(body.reason),
      ...CLEAR_OFFER,
    })
    .eq("id", id)
    .eq("status", order.status);
  write = order.rider_id ? write.eq("rider_id", order.rider_id) : write.is("rider_id", null);
  const { data, error } = await write.select("id, rider_id").maybeSingle();
  if (error) return c.json({ error: error.message }, 400);
  if (!data) return c.json({ ...STALE }, 409);

  await afterCancel({
    order,
    written: data,
    canceledBy: "system",
    reason: body.reason === "no_rider" ? "no_rider" : null,
    riderCopy: (_type, ref) => riderStaffCanceledCopy(ref),
  });

  await logStaffAction(id, user.id, "cancel", {
    reason: body.reason,
    details: { note: body.note ?? null, notify: body.notify, from_status: order.status },
  });

  if (body.notify && order.customer_id) {
    const copy = customerCanceledCopy(orderRef(id));
    await createNotification({
      userId: order.customer_id,
      role: "customer",
      type: order.type === "ride" ? "ride" : order.type === "courier" ? "courier" : "order",
      ...copy.en,
      contentFr: copy.fr,
      contentAr: copy.ar,
    }).catch(() => null);
  }

  return c.json({ ok: true as const, status: "canceled" }, 200);
});

export default app;
