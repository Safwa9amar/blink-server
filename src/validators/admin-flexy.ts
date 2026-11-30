// Staff views of merchant wallets + Flexy orders (routes/blink-cash/admin-flexy.ts).
import { z } from "@hono/zod-openapi";

const q = (name: string) => z.string().trim().max(80).optional().openapi({ param: { name, in: "query" } });

export const MerchantWalletsQuery = z.object({
  q: q("q"),
  status: z.enum(["active", "frozen"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const StoreRef = z.object({ id: z.string().uuid(), name: z.string() });

export const MerchantWalletsResponse = z
  .object({
    items: z.array(
      z.object({
        user_id: z.string().uuid(),
        name: z.string().nullable(),
        phone: z.string().nullable(),
        email: z.string().nullable(),
        stores: z.array(StoreRef),
        balance: z.number(),
        held: z.number(),
        status: z.string(),
        last_entry_at: z.string().nullable(),
        flexy_spent_30d: z.number().openapi({ description: "Sum of delivered (sent) Flexy / card orders' price over the last 30 days" }),
      })
    ),
    total: z.number().int(),
  })
  .openapi("MerchantWalletsAdmin");

export const MerchantWalletQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const MerchantWalletDetail = z
  .object({
    balance: z.number(),
    held: z.number(),
    status: z.string(),
    merchant: z.object({ user_id: z.string().uuid(), name: z.string().nullable(), phone: z.string().nullable(), stores: z.array(StoreRef) }),
    entries: z.array(
      z.object({
        id: z.string().uuid(),
        kind: z.string(),
        amount: z.number(),
        balance_after: z.number(),
        memo: z.string().nullable(),
        ref_type: z.string().nullable(),
        ref_id: z.string().nullable(),
        created_at: z.string(),
        actor_name: z.string().nullable(),
      })
    ),
    total: z.number().int(),
  })
  .openapi("MerchantWalletAdmin");

const orderStatus = z.enum(["pending", "sent", "failed", "rejected", "expired", "unknown", "refunded"]);
const iso = (name: string) => z.string().trim().max(40).optional().openapi({ param: { name, in: "query" }, description: "ISO date/time" });

export const FlexyOrdersQuery = z.object({
  q: q("q"),
  status: orderStatus.optional(),
  kind: z.enum(["topup", "voucher"]).optional(),
  from: iso("from"),
  to: iso("to"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const FlexyAdminOrder = z
  .object({
    id: z.string().uuid(),
    created_at: z.string(),
    merchant: z.object({ user_id: z.string().uuid(), name: z.string().nullable() }),
    store: z.object({ id: z.string().uuid().nullable(), name: z.string().nullable() }),
    kind: z.enum(["topup", "voucher"]),
    operator: z.string().nullable(),
    phone: z.string().nullable(),
    voucher_name: z.string().nullable(),
    face_value: z.number(),
    price: z.number().openapi({ description: "What the merchant paid" }),
    provider_amount: z.number().nullable().openapi({ description: "Blink's cost at Chargily Pro" }),
    status: orderStatus,
    provider_status: z.string().nullable(),
    error_code: z.string().nullable(),
  })
  .openapi("FlexyAdminOrder");

export const FlexyOrdersAdminResponse = z
  .object({
    items: z.array(FlexyAdminOrder),
    total: z.number().int(),
    totals: z
      .object({ count: z.number().int(), face_value: z.number(), price: z.number(), provider_amount: z.number(), blink_margin: z.number() })
      .openapi({ description: "Over delivered (sent) orders matching the filters: blink_margin = sum(price - provider_amount)" }),
  })
  .openapi("FlexyOrdersAdmin");
