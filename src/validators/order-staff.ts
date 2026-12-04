import { z } from "@hono/zod-openapi";
import { COMPENSATION_KINDS, STAFF_CANCEL_REASONS } from "../lib/order-staff";

// Staff (console) actions on an order — src/routes/orders/admin-*.ts.
// Tagged admin-orders: kept out of the mobile client.

const orderId = z.string().uuid().openapi({ param: { name: "id", in: "path" } });
export const StaffOrderParam = z.object({ id: orderId });

/** The order `status` the console showed; a different one now → 409 `code: stale`. */
const expectedStatus = z.string().min(1).max(40).openapi({
  description: "The order status the caller saw. A different current status answers 409 { code: 'stale' }.",
});

export const staffOrderRidersResponse = z
  .object({
    riders: z.array(
      z.object({
        id: z.string().uuid(),
        name: z.string(),
        photo_url: z.string().nullable(),
        rating: z.number().nullable(),
        distance_km: z.number().nullable(),
        eta_min: z.number().nullable(),
        availability: z.enum(["available", "busy", "offline"]),
        requested: z.boolean(),
        declined: z.boolean(),
      })
    ),
  })
  .openapi("StaffOrderRidersResponse");

export const staffOfferSchema = z
  .object({ rider_id: z.string().uuid(), expected_status: expectedStatus })
  .openapi("StaffOrderOfferBody");
export const staffOfferResponse = z
  .object({ ok: z.literal(true), expires_at: z.string() })
  .openapi("StaffOrderOfferResponse");

export const staffOkResponse = z.object({ ok: z.literal(true) }).openapi("StaffOrderOk");

export const staffCancelSchema = z
  .object({
    reason: z.enum(STAFF_CANCEL_REASONS),
    note: z.string().trim().max(500).optional(),
    notify: z.boolean(),
    expected_status: expectedStatus,
  })
  .openapi("StaffOrderCancelBody");

export const staffStatusSchema = z
  .object({
    status: z.string().min(1).max(40),
    reason: z.string().trim().min(5).max(500),
    expected_status: expectedStatus,
  })
  .openapi("StaffOrderStatusBody");

export const staffStatusResponse = z
  .object({ ok: z.literal(true), status: z.string() })
  .openapi("StaffOrderStatusResponse");

export const staffCompensateSchema = z
  .object({
    kind: z.enum(COMPENSATION_KINDS),
    item_indexes: z.array(z.number().int().min(0)).max(100).optional(),
    amount: z.number().positive().max(1_000_000).optional(),
    reason: z.string().trim().min(5).max(500),
    idempotency_key: z.string().uuid(),
  })
  .openapi("StaffOrderCompensateBody");

export const staffCompensateResponse = z
  .object({ ok: z.literal(true), coupon_code: z.string(), amount: z.number() })
  .openapi("StaffOrderCompensateResponse");

export const staffNoteSchema = z
  .object({ text: z.string().trim().min(1).max(1000) })
  .openapi("StaffOrderNoteBody");
