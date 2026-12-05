// Blink POS offline sync — purchase order, direct purchase and supplier-payment operations: payloads and refusals (stage 3B).
import { z } from "zod";
import { mapPurchaseError } from "./pos-purchases";
import { rejectWithIssue } from "./pos-sync-catalog";
import type { OpOutcome } from "./pos-sync";

/**
 * A SQL function raised `code:<code>[:<arg>]`: turn the ones we know (and any other `code:` text) into a final refusal
 * with a review item. A value the database cannot store (class 22) is refused too. null = not one of ours: the handler
 * throws and the till retries.
 */
export function rpcRefusal(opId: string, kind: string, message: string | undefined | null, details: Record<string, unknown>, dbCode?: string | null): OpOutcome | null {
  const known = mapPurchaseError(message);
  if (known) return rejectWithIssue(opId, kind, known.code, known.message, { ...details, arg: known.arg ?? null });
  const raw = /code:([a-z_]+)(?::(.*))?/.exec(message ?? "");
  if (raw) return rejectWithIssue(opId, kind, raw[1], raw[2] ?? raw[1].replace(/_/g, " "), { ...details, arg: raw[2] ?? null });
  if (dbCode?.startsWith("22")) return rejectWithIssue(opId, kind, "unrecordable", (message ?? "Value cannot be recorded.").slice(0, 200), details);
  return null;
}

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const money = z.number().min(0).max(999_999_999);
const qty = z.number().positive().max(999_999_999);
const poLine = z.object({ product_id: uuid, quantity: qty, cost_price: money }).strict();

export const poCreatePayload = z
  .object({
    po_id: uuid,
    supplier_id: uuid,
    expected_delivery_date: z.string().nullish(),
    notes: z.string().max(2000).nullish(),
    items: z.array(poLine).min(1).max(500),
    receive_now: z.boolean().optional(),
    /** The id the till chose for the "received now" payment row (so it can show it before its next pull). Ignored when no payment is made. */
    payment_id: uuid.optional(),
    payment: z.object({ mode: z.enum(["full", "partial", "credit"]), amount: qty.optional() }).strict().optional(),
  })
  .strict()
  .refine((v) => !v.payment || v.receive_now, { message: "A payment can only be recorded when the order is received now." });

export const poReceivePayload = z
  .object({ po_id: uuid, lines: z.array(z.object({ product_id: uuid, received_now: qty, expiry_date: day.optional() }).strict()).min(1).max(500) })
  .strict();
export const poDeletePayload = z.object({ po_id: uuid }).strict();
export const directCreatePayload = z
  .object({
    purchase_id: uuid,
    vendor_name: z.string().trim().max(200).nullish(),
    notes: z.string().max(2000).nullish(),
    items: z.array(poLine.extend({ new_pos_price: z.number().positive().optional(), expiry_date: day.optional() }).strict()).min(1).max(500),
  })
  .strict();
export const directDeletePayload = z.object({ purchase_id: uuid }).strict();

/** The words of a refused receipt, for the owner's list. An over-receipt usually means two tills booked the same delivery. */
export function receiveRefusalText(code: string, arg: string | null): string {
  if (code === "over_receive") return `More was received than ordered${arg ? ` for ${arg}` : ""}. Another till may have booked the same delivery: check the stock.`;
  return code;
}
