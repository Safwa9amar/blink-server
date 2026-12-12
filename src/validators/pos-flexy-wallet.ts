// POS Flexy wallet (routes/pos/flexy/wallet.ts): online top-up + the merchant's own ledger.
import { z } from "../openapi";
import { METHOD_IDS } from "../lib/payments/core";
import { TOPUP_MAX, TOPUP_MIN } from "../lib/merchant-wallet";

const method = z.enum(METHOD_IDS).openapi({ description: "edahabia | cib | card — only what GET /topup-options lists" });

export const MerchantTopupErrorSchema = z
  .object({ error: z.string(), code: z.string().optional(), limit: z.number().optional() })
  .openapi("PosFlexyWalletError");

export const MerchantTopupOptions = z
  .object({
    min: z.number(),
    max: z.number(),
    quick_amounts: z.array(z.number()),
    methods: z.array(z.object({ id: method, label: z.string(), min_amount: z.number().nullable() })),
  })
  .openapi("PosFlexyWalletTopupOptions");

export const MerchantTopupQuoteQuery = z.object({
  amount: z.coerce.number().int().openapi({ description: `Whole DZD, ${TOPUP_MIN}-${TOPUP_MAX}` }),
  method,
});

export const MerchantTopupQuoteResponse = z
  .object({ amount: z.number().openapi({ description: "What the wallet receives" }), fees: z.number(), total: z.number().openapi({ description: "What the merchant pays (amount + fees)" }) })
  .openapi("PosFlexyWalletTopupQuote");

export const MerchantTopupBody = z
  .object({
    amount: z.number().int().openapi({ description: `Whole DZD, ${TOPUP_MIN}-${TOPUP_MAX}: credited to the wallet; the fees are added to what is charged` }),
    method,
    locale: z.enum(["ar", "fr", "en"]).optional().openapi({ description: "Language of the checkout page" }),
  })
  .openapi("PosFlexyWalletTopupBody");

export const MerchantTopupResponse = z
  .object({ payment_id: z.string().uuid(), checkout_url: z.string(), amount: z.number(), fees: z.number(), total: z.number() })
  .openapi("PosFlexyWalletTopupResponse");

export const TopupIdParam = z.object({ payment_id: z.string().uuid().openapi({ param: { name: "payment_id", in: "path" } }) });

export const MerchantTopupStatus = z
  .object({
    payment_id: z.string().uuid(),
    status: z.enum(["pending", "paid", "failed", "canceled", "expired"]),
    method: z.string(),
    amount: z.number(),
    fees: z.number(),
    total: z.number(),
    failure_reason: z.string().nullable(),
    created_at: z.string(),
    paid_at: z.string().nullable(),
    balance: z.number().openapi({ description: "The wallet balance now" }),
  })
  .openapi("PosFlexyWalletTopupStatus");

export const MerchantEntriesQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  direction: z.enum(["in", "out"]).optional().openapi({ description: "in = credits only, out = debits only (default: both)" }),
});

export const MerchantEntriesResponse = z
  .object({
    items: z.array(
      z.object({
        id: z.string().uuid(),
        kind: z.string().openapi({ description: "order_earning | topup_online | adjustment | flexy_purchase | flexy_refund | deposit | withdrawal | reversal | opening_balance …" }),
        amount: z.number().openapi({ description: "Signed: + credit, - debit" }),
        balance_after: z.number(),
        memo: z.string().nullable().openapi({ description: "adjustment: the staff's reason" }),
        created_at: z.string(),
        order: z
          .object({ kind: z.string(), operator: z.string().nullable(), phone: z.string().nullable(), voucher_name: z.string().nullable() })
          .nullable()
          .openapi({ description: "The Flexy order behind a flexy_purchase / flexy_refund line" }),
        store_order: z
          .object({ id: z.string().uuid(), type: z.string(), store_name: z.string().nullable(), subtotal: z.number().nullable(), status: z.string().nullable() })
          .nullable()
          .openapi({ description: "The online order behind an order_earning line (paid with Blink Cash, credited at delivery)" }),
        transaction: z
          .object({
            id: z.string().uuid(),
            type: z.string(),
            status: z.string(),
            method: z.string().nullable(),
            amount: z.number(),
            fees: z.number(),
            total: z.number(),
            completed_at: z.string().nullable(),
            shop_name: z.string().nullable(),
          })
          .nullable()
          .openapi({ description: "The cash request behind a withdrawal / deposit / reversal line" }),
      })
    ),
    total: z.number().int(),
    page: z.number().int(),
    limit: z.number().int(),
    balance: z.number(),
    held: z.number().openapi({ description: "Reserved by pending withdrawals" }),
    available: z.number().openapi({ description: "balance - held" }),
    frozen: z.boolean(),
  })
  .openapi("PosFlexyWalletEntries");
