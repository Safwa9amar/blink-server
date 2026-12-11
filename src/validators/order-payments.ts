import { z } from "@hono/zod-openapi";

// Paying an order / ride / courier request with Blink Cash
// (docs/superpowers/specs/2026-12-11-blink-cash-order-payments-design.md). Shared by
// POST /orders, POST /ride/requests and POST /courier/requests.

export const PAYMENT_METHODS = ["cash", "blink_cash"] as const;
export const PaymentMethodSchema = z.enum(PAYMENT_METHODS).openapi("OrderPaymentMethod");
export const PaymentStatusSchema = z.enum(["held", "captured", "released"]).openapi("OrderPaymentStatus");

/** The two request fields of a payment (both optional: older apps send neither and pay cash). */
export const orderPaymentFields = {
  /** How the customer pays. Default `cash` (the rider collects the total). */
  payment_method: PaymentMethodSchema.optional().openapi({
    description:
      "`cash` (default) or `blink_cash`: the total is reserved on the customer's Blink Cash wallet now, charged when the order is delivered / the ride completes, and released in full on any cancellation.",
  }),
  /** The customer's PIN, required with `blink_cash` (verified like POST /auth/pin/verify, never stored or logged). */
  pin: z
    .string()
    .length(4)
    .regex(/^\d{4}$/)
    .optional()
    .openapi({
    description: "The customer's PIN. Required with `payment_method: blink_cash`.",
  }),
};

/** 4xx `code`s of a refused Blink Cash payment (no order is created). */
export const ORDER_PAYMENT_ERROR_CODES = [
  "order_payments_disabled",
  "pin_required",
  "pin_not_set",
  "insufficient_funds",
  "wallet_frozen",
  "pin_locked",
  "payment_method_mismatch",
] as const;

/**
 * A refused Blink Cash payment. 400: order_payments_disabled / pin_required / pin_not_set /
 * insufficient_funds / payment_method_mismatch. 403: wallet_frozen, a wrong PIN (no `code`,
 * `attempts_left`) or pin_locked (`retry_after` seconds).
 */
export const OrderPaymentError = z
  .object({
    error: z.string(),
    code: z.enum(ORDER_PAYMENT_ERROR_CODES).optional(),
    /** A wrong PIN: tries left before the PIN locks. */
    attempts_left: z.number().optional(),
    /** pin_locked: seconds until the PIN can be tried again. */
    retry_after: z.number().optional(),
  })
  .openapi("OrderPaymentError");
