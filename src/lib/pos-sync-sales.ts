// Blink POS offline sync — the "sale.create" operation: its payload and how the SQL result
// (pos_complete_sale_offline) becomes an outcome with review items. Pure; the handler is in pos-sync-handlers.ts.
import { z } from "zod";
import type { OpIssue, OpOutcome } from "./pos-sync";
import { POS_CANCEL_REASONS } from "../validators/pos-sales";

const MAX_SALE_TOTAL = 9_999_999_999;
const uuid = z.string().uuid();
const productLine = z
  .object({
    product_id: uuid,
    quantity: z.number().min(0.001).max(999_999),
    price: z.number().nonnegative().max(99_999_999),
    title: z.string().max(300).default(""),
  })
  .strict();
const packLine = z
  .object({
    pack_id: uuid,
    quantity: z.number().int().min(1).max(999_999),
    price: z.number().nonnegative().max(99_999_999),
    name: z.string().max(300).default(""),
    items: z.array(z.object({ product_id: uuid, name: z.string().max(300).default(""), quantity: z.number().nonnegative().max(9999), free_qty: z.number().nonnegative().max(9999).default(0) })).max(100),
  })
  .strict();

/** What the till sends for one sale. Prices are what it charged; titles and pack contents are what it showed. */
export const saleCreatePayload = z.object({
  sale_id: uuid,
  receipt_no: z.string().regex(/^\d{1,4}-\d{6,}$/, "receipt number must be <till>-<counter>"),
  items: z.array(z.union([productLine, packLine])).min(1).max(500),
  payment_type: z.enum(["cash", "card", "credit"]),
  customer_id: uuid.nullable().optional(),
  amount_paid: z.number().nonnegative().max(999_999_999).optional(),
  discount: z.number().nonnegative().max(999_999_999).optional(),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).superRefine((p, ctx) => {
  // The database column holds 12 digits: a bigger sale could never be recorded.
  const total = p.items.reduce((sum, l) => sum + l.price * l.quantity, 0);
  if (total > MAX_SALE_TOTAL) ctx.addIssue({ code: "custom", message: "The sale total is too large." });
});
export type SaleCreatePayload = z.infer<typeof saleCreatePayload>;

/** The jsonb pos_complete_sale_offline returns. A duplicate answer is the first three fields merged with the flags stored on the sale (sync_flags; none for a sale from before they existed). */
export interface OfflineSaleResult {
  sale_id: string;
  receipt_no: string;
  duplicate: boolean;
  total_amount?: number;
  discount?: number;
  final_amount?: number;
  amount_paid?: number;
  debt?: number;
  stock_before?: { product_id: string; before: number }[];
  warnings?: { product_id: string; title: string | null; stock_after: number }[];
  price_diffs?: { product_id: string; title: string | null; charged: number; catalog: number; quantity: number }[];
  missing_products?: { title: string; quantity: number; price: number }[];
  over_limit?: boolean;
  balance_after?: number | null;
  credit_limit?: number | null;
  customer_missing?: boolean;
  renumbered?: boolean;
}

/** A duplicate answer carries the flags stored with the sale, so the issues come out the same as the first time. */
export function saleOutcome(r: OfflineSaleResult, ctx: { occurredAt: string; serverNow: Date; blockHours: number }): OpOutcome {
  const result = { sale_id: r.sale_id, receipt_no: r.receipt_no };

  const about = { sale_id: r.sale_id, receipt_no: r.receipt_no, final_amount: r.final_amount ?? 0 };
  const issues: OpIssue[] = [];
  if (r.price_diffs?.length) issues.push({ kind: "price_differs", severity: "review", details: { ...about, lines: r.price_diffs } });
  if (r.missing_products?.length) issues.push({ kind: "product_deleted", severity: "review", details: { ...about, lines: r.missing_products } });
  if (r.over_limit) issues.push({ kind: "credit_limit_passed", severity: "review", details: { ...about, debt: r.debt ?? 0, balance_after: r.balance_after ?? null, credit_limit: r.credit_limit ?? null } });
  if (r.customer_missing) issues.push({ kind: "customer_missing", severity: "review", details: { ...about, debt: r.debt ?? 0 } });
  if (r.renumbered) issues.push({ kind: "receipt_renumbered", severity: "info", details: about });
  const ageH = (ctx.serverNow.getTime() - Date.parse(ctx.occurredAt)) / 3_600_000;
  if (ageH > ctx.blockHours) issues.push({ kind: "late_offline", severity: "review", details: { ...about, hours_late: Math.round(ageH) } });

  return { status: issues.some((i) => i.severity === "review") ? "review" : "applied", result, issues };
}

export const saleCancelPayload = z.object({
  sale_id: uuid,
  reason: z.enum(POS_CANCEL_REASONS),
  note: z.string().trim().max(300).optional(),
  /** Who cancelled it, as shown on the till (staff or owner name). */
  actor_name: z.string().trim().min(1).max(120),
});

/** pos_cancel_sale refused: decide whether that is final. A repeat of a cancel already applied is success. */
export function cancelOutcome(known: { code: string; message: string }): OpOutcome {
  if (known.code === "already_cancelled") return { status: "applied", result: { already_cancelled: true } };
  return { status: "rejected", code: known.code, error: known.message };
}

/**
 * A pos_* RPC failed. A POS| error is decided by `onKnown`; a data exception (SQLSTATE 22xxx: the values can
 * never be stored) is refused for good so it cannot block the till's queue; everything else (including a
 * 23505 race on pos_sales_pkey) THROWS so the operation is retried.
 */
export function rpcErrorOutcome(
  error: { code?: string; message?: string } | null,
  known: { code: string; message: string } | null,
  onKnown: (k: { code: string; message: string }) => OpOutcome
): OpOutcome {
  if (known) return onKnown(known);
  if (error?.code?.startsWith("22")) return { status: "rejected", code: "unrecordable", error: (error.message ?? "Value cannot be recorded.").slice(0, 200) };
  throw new Error(error?.message ?? "rpc returned nothing");
}
