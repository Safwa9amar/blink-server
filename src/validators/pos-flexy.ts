// Blink POS Flexy + cards — request/response schemas (routes/pos/flexy).
import { z } from "../openapi";

const status = z.enum(["pending", "sent", "failed", "rejected", "expired", "unknown", "refunded"]);

export const FlexyOrderSchema = z
  .object({
    id: z.string().uuid().openapi({ description: "Also the Chargily request_number" }),
    kind: z.enum(["topup", "voucher"]),
    status: status.openapi({ description: "refunded = Chargily refused or failed it and the merchant got the money back (provider_status keeps the raw verdict)" }),
    provider_status: z.string().nullable(),
    operator: z.string().nullable(),
    mode: z.string().nullable(),
    phone: z.string().nullable().openapi({ description: "Local form 0XXXXXXXXX" }),
    voucher_id: z.string().nullable(),
    voucher_name: z.string().nullable(),
    voucher_category: z.string().nullable(),
    quantity: z.number().int(),
    face_value: z.number().openapi({ description: "What the customer pays / the card's value" }),
    price: z.number().openapi({ description: "What the merchant pays from Blink Cash" }),
    commission_pct: z.number(),
    profit: z.number().openapi({ description: "face_value - price" }),
    voucher_serial: z.string().nullable(),
    voucher_key: z.string().nullable().openapi({ description: "SENSITIVE. Only on the purchase response; lists carry voucher_key_masked, POST /orders/{id}/reveal returns it (owner/manager, audited)" }),
    voucher_key_masked: z.string().nullable().openapi({ description: "••••1234" }),
    customer_name: z.string().nullable(),
    error_code: z.string().nullable(),
    error_message: z.string().nullable(),
    refunded: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
    settled_at: z.string().nullable(),
  })
  .openapi("PosFlexyOrder");

export const FlexyErrorSchema = z
  .object({
    error: z.string(),
    code: z.string().optional().openapi({
      description:
        "flexy_unavailable | service_unavailable | insufficient_balance | wallet_frozen | invalid_number | operator_mismatch | invalid_amount | not_found | out_of_stock | mode_inactive",
    }),
  })
  .openapi("PosFlexyError");

export const FlexyBalanceSchema = z
  .object({
    balance: z.number(),
    held: z.number(),
    available: z.number().openapi({ description: "balance - held: what a purchase can use" }),
    frozen: z.boolean(),
  })
  .openapi("PosFlexyBalance");

export const FlexyCatalogSchema = z
  .object({
    topup: z.object({ min: z.number(), max: z.number(), quick_amounts: z.array(z.number()), commission_pct: z.number() }),
    operators: z.array(
      z.object({
        id: z.number(),
        key: z.string().openapi({ description: "mobilis | djezzy | ooredoo (what POST /topups takes)" }),
        name: z.string(),
        logo: z.string().nullable(),
        first_number: z.array(z.string()),
        number_length: z.array(z.number()),
        modes: z.array(z.object({ id: z.number(), name: z.string(), face_value: z.number(), price: z.number() })),
      })
    ),
    voucher_categories: z.array(
      z.object({
        id: z.number(),
        name: z.string(),
        image: z.string().nullable(),
        redeem_link: z.string().nullable(),
        redeem_instructions: z.string().nullable(),
        cards: z.array(z.object({ id: z.number(), name: z.string(), image: z.string().nullable(), face_value: z.number(), price: z.number(), out_of_stock: z.boolean() })),
      })
    ),
  })
  .openapi("PosFlexyCatalog");

const idempotencyKey = z.string().trim().min(8).max(80).openapi({ description: "Client-generated (uuid) per attempt: a retry with the same key never charges twice" });

export const posFlexyTopupSchema = z
  .object({
    operator: z.string().trim().min(1).max(20).openapi({ description: "mobilis | djezzy | ooredoo" }),
    mode_id: z.number().int().positive().optional().openapi({ description: "A bundle from the catalog (then value is ignored)" }),
    phone: z.string().trim().min(8).max(20),
    value: z.number().int().optional().openapi({ description: "DZD, 10-5000 (plain top-up)" }),
    customer_name: z.string().trim().max(80).optional(),
    idempotency_key: idempotencyKey,
  })
  .refine((b) => b.mode_id !== undefined || b.value !== undefined, { message: "value or mode_id is required" })
  .openapi("PosFlexyTopupBody");

export const posFlexyVoucherSchema = z
  .object({
    voucher_id: z.number().int().positive(),
    quantity: z.number().int().min(1).max(10),
    customer_name: z.string().trim().max(80).optional(),
    idempotency_key: idempotencyKey,
  })
  .openapi("PosFlexyVoucherBody");

export const FlexyTopupResponse = z
  .object({ order: FlexyOrderSchema, replayed: z.boolean(), balance: FlexyBalanceSchema })
  .openapi("PosFlexyTopupResponse");

export const FlexyVoucherResponse = z
  .object({ orders: z.array(FlexyOrderSchema).openapi({ description: "One per card; each carries its voucher_key once" }), balance: FlexyBalanceSchema })
  .openapi("PosFlexyVoucherResponse");

export const flexyOrdersQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(30),
  status: status.optional(),
  kind: z.enum(["topup", "voucher"]).optional(),
  from: z.string().optional().openapi({ description: "ISO date/time, inclusive" }),
  to: z.string().optional().openapi({ description: "ISO date/time, exclusive" }),
});

export const FlexyOrdersResponse = z
  .object({
    orders: z.array(FlexyOrderSchema),
    total: z.number().int(),
    page: z.number().int(),
    page_size: z.number().int(),
    totals: z
      .object({ count: z.number().int(), sold: z.number(), cost: z.number(), profit: z.number() })
      .openapi({ description: "Delivered (sent) orders in the filtered range: face value sold, what the merchant paid, profit" }),
  })
  .openapi("PosFlexyOrders");

export const FlexyRevealResponse = z.object({ voucher_key: z.string(), voucher_serial: z.string().nullable() }).openapi("PosFlexyReveal");
