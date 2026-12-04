import { createNotification } from "../../lib/notifications";
import {
  canCompensate,
  compensationAmount,
  compensationCap,
  compensationCopy,
  needsSuperAdmin,
} from "../../lib/order-staff";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { staffCompensateResponse, staffCompensateSchema, StaffOrderParam } from "../../validators/order-staff";
import { orderRef } from "../merchant/shared";
import { opsStaff, staffError } from "./admin-shared";

const app = router();

// ─── Staff: compensate a customer with a coupon ──────────────────────
// Orders are cash and customers have no wallet, so a "refund" is a fixed coupon
// (customer_coupons, source `staff`, 60 days, no minimum). The amount is
// computed here from the order's own lines (lib/order-staff compensationAmount;
// only `custom` carries an amount) and the coupon + cap check + staff-action row
// are ONE SQL function (admin_compensate_order) that locks the order row, so
// concurrent submits are checked one after the other against every earlier
// compensation, and a repeated idempotency_key returns the first coupon.
//   delivered: all compensations together <= the order total.
//   canceled / merchant_rejected: all together <= 500 Da.
//   anything else: 409 not_final.   Above 5,000 Da: super_admin only (403).
// Errors: 400 invalid_items | invalid_amount | nothing_to_compensate;
// 403 needs_super_admin; 404; 409 not_final | cap_exceeded | idempotency_conflict;
// 503 migration_pending.
const route = createRoute({
  method: "post",
  path: "/admin/{id}/compensate",
  operationId: "adminCompensateOrder",
  tags: ["admin-orders"],
  security: bearer,
  middleware: [opsStaff] as const,
  request: { params: StaffOrderParam, body: { ...json(staffCompensateSchema), required: true } },
  responses: {
    200: json(staffCompensateResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: staffError("not_final, cap_exceeded or idempotency_conflict"),
    503: staffError("migration_pending: the migration isn't applied yet"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("id, customer_id, status, total, delivery_fee, items")
    .eq("id", id)
    .maybeSingle();
  if (!order) return c.json({ error: "Order not found" }, 404);
  if (!canCompensate(order.status)) {
    return c.json({ error: "Only an order that is over can be compensated", code: "not_final" }, 409);
  }

  const computed = compensationAmount(order, body);
  if (!computed.ok) return c.json({ error: computed.error, code: computed.code }, 400);
  const { amount } = computed;

  const isSuper = user.staff_role === "super_admin";
  if (needsSuperAdmin(amount) && !isSuper) {
    return c.json({ error: "Compensations above 5,000 Da need a super admin", code: "needs_super_admin" }, 403);
  }

  const { data, error } = await supabaseAdmin.rpc("admin_compensate_order", {
    p_order: id,
    p_actor: user.id,
    p_kind: body.kind,
    p_amount: amount,
    p_reason: body.reason,
    p_key: body.idempotency_key,
    p_is_super: isSuper,
    p_details: body.kind === "items" ? { item_indexes: body.item_indexes } : {},
  });
  if (error) {
    switch (error.message) {
      case "not_found":
        return c.json({ error: "Order not found" }, 404);
      case "not_final":
        return c.json({ error: "Only an order that is over can be compensated", code: "not_final" }, 409);
      case "needs_super_admin":
        return c.json({ error: "Compensations above 5,000 Da need a super admin", code: "needs_super_admin" }, 403);
      case "idempotency_conflict":
        return c.json({ error: "This idempotency key was used for another order", code: "idempotency_conflict" }, 409);
      case "invalid_amount":
        return c.json({ error: "Nothing to compensate on this order", code: "nothing_to_compensate" }, 400);
      case "cap_exceeded": {
        const remaining = Number(error.details ?? 0);
        const cap = compensationCap(order);
        return c.json(
          {
            error: `This would exceed the compensation limit for this order (${cap} Da); ${remaining} Da left`,
            code: "cap_exceeded",
          },
          409
        );
      }
    }
    // Function missing (migration not applied): PostgREST 404 / PGRST202, or 42883.
    if (error.code === "PGRST202" || error.code === "42883" || error.code === "42P01") {
      return c.json({ error: "Compensation isn't available yet", code: "migration_pending" }, 503);
    }
    return c.json({ error: error.message }, 400);
  }

  const result = data as { coupon_code: string; amount: number | string; customer_id: string; replay: boolean };
  if (!result.replay && result.customer_id) {
    const copy = compensationCopy(orderRef(id), Number(result.amount), result.coupon_code);
    await createNotification({
      userId: result.customer_id,
      role: "customer",
      type: "promo",
      ...copy.en,
      contentFr: copy.fr,
      contentAr: copy.ar,
      createdBy: user.id,
    }).catch(() => null);
  }
  return c.json({ ok: true as const, coupon_code: result.coupon_code, amount: Number(result.amount) }, 200);
});

export default app;
