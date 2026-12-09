// Blink POS offline sync — one handler per operation kind, each calling the same code as its online endpoint.
import { env } from "../config/env";
import { notifyLowStock } from "./low-stock";
import type { PosStaffRole } from "./pos-auth";
import { effective, type PermissionKey, type Permissions } from "./pos-permissions";
import { SALE_HAS_RETURNS_MESSAGE, saleHasReturns } from "./pos-sale-returns-db";
import { parseDueDateInput, parsePosDbError } from "./pos-sales";
import { storeOfflineLimits, type OfflineLimits, type OpHandler } from "./pos-sync";
import { CATALOG_SYNC_HANDLERS } from "./pos-sync-catalog-handlers";
import { cancelOutcome, rpcErrorOutcome, saleCancelPayload, manualLinePrices, saleCreatePayload, saleOutcome, type OfflineSaleResult } from "./pos-sync-sales";
import { mapSaleProductIds, resolveAlias, resolveAliases } from "./pos-sync-aliases";
import { INVOICE_HANDLERS } from "./pos-sync-invoice-handlers";
import { MONEY_HANDLERS } from "./pos-sync-money-handlers";
import { SUPPLIER_SYNC_HANDLERS } from "./pos-sync-supplier-handlers";
import { API_CALL_HANDLER } from "./pos-sync-api-call";
import { supabaseAdmin } from "./supabase";

/** The offline limits of one store (its own, else the global default). A failed read falls back to the default. */
export async function loadStoreOfflineLimits(storeId: string): Promise<OfflineLimits> {
  const { data } = await supabaseAdmin.from("stores").select("pos_settings").eq("id", storeId).maybeSingle();
  return storeOfflineLimits(data?.pos_settings, env);
}

/** Whether the op's author (the owner when no role) holds `key`, from their permissions as of replay time. */
const staffCan = (ctx: { staffRole: PosStaffRole | null; staffPermissions?: Permissions | null }, key: PermissionKey) =>
  ctx.staffRole === null || effective({ role: ctx.staffRole, permissions: ctx.staffPermissions }, key);

/** Every handler of the group refuses an author who does not hold `key` (the online routes' gate, applied offline). */
const guarded = (handlers: Record<string, OpHandler>, key: PermissionKey): Record<string, OpHandler> =>
  Object.fromEntries(
    Object.entries(handlers).map(([kind, h]) => [
      kind,
      (async (ctx, payload) => (staffCan(ctx, key) ? h(ctx, payload) : { status: "rejected", code: "pos_role_denied", error: "This staff member is not allowed to do this." })) as OpHandler,
    ])
  );

export const SYNC_HANDLERS: Record<string, OpHandler> = {
  // Stage 3A: product.*, category.*, stock.adjust
  ...CATALOG_SYNC_HANDLERS,
  // Stage 3B: supplier.*, supplier.payment.*, po.*, directPurchase.*
  ...guarded(SUPPLIER_SYNC_HANDLERS, "purchases"),

  /** "Send test record" in the sync centre: proves queue -> push -> record -> result. */
  "sync.ping": async (ctx) => ({ status: "applied", result: { received_at: new Date().toISOString(), occurred_at: ctx.occurredAt } }),

  /**
   * A sale the till already made. Never refused for a business reason (pos_complete_sale_offline);
   * refused only when malformed or made by a role that may not sell. Safe to repeat: the sale id is the key.
   */
  "sale.create": async (ctx, payload) => {
    if (!staffCan(ctx, "till_sell")) {
      return { status: "rejected", code: "pos_role_denied", error: "This staff member cannot record sales." };
    }
    const parsed = saleCreatePayload.safeParse(payload);
    if (!parsed.success) {
      return { status: "rejected", code: "invalid_payload", error: parsed.error.issues[0]?.message ?? "Invalid sale." };
    }
    const p = parsed.data;
    // A due date in the past is fine here: it was in the future when the sale was made.
    const due = p.payment_type === "credit" && p.due_date ? parseDueDateInput(p.due_date) : null;

    // A product made on a till and merged into an existing one is found through its alias (else no stock would move).
    const items = await mapSaleProductIds(p.items, (ids) => resolveAliases(ctx.storeId, "product", ids));
    const { data, error } = await supabaseAdmin.rpc("pos_complete_sale_offline", {
      p_store_id: ctx.storeId,
      p_staff_id: ctx.staffId,
      p_actor_user_id: ctx.actorUserId,
      p_device_id: ctx.deviceId,
      p_sale_id: p.sale_id,
      p_occurred_at: ctx.occurredAt,
      p_receipt_no: p.receipt_no,
      p_items: items,
      p_payment_type: p.payment_type,
      // A customer made on a till and merged into an existing one is found through its alias.
      p_customer_id: p.payment_type === "credit" && p.customer_id ? await resolveAlias(ctx.storeId, "customer", p.customer_id) : null,
      p_amount_paid: p.amount_paid ?? null,
      p_discount: p.discount ?? 0,
      p_due_date: due ? due.toISOString() : null,
    });
    if (error || !data) {
      return rpcErrorOutcome(error, parsePosDbError(error?.message), (k) => ({ status: "rejected", code: k.code, error: k.message }));
    }
    const result = data as OfflineSaleResult;
    if (!result.duplicate) {
      // Same low-stock alert as the online till; it never throws.
      await notifyLowStock(ctx.storeId, (result.stock_before ?? []).map((s) => ({ productId: s.product_id, before: Number(s.before) })));
    }
    return saleOutcome(result, { occurredAt: ctx.occurredAt, serverNow: new Date(), blockHours: (await loadStoreOfflineLimits(ctx.storeId)).block_h, manualPrices: manualLinePrices(items) });
  },

  /** Cancel / refund a sale. Queued after its sale.create on the same till, so the sale is always there first. */
  "sale.cancel": async (ctx, payload) => {
    if (!staffCan(ctx, "sale_cancel")) {
      return { status: "rejected", code: "pos_role_denied", error: "Only the owner or a staff member allowed to cancel sales can do this." };
    }
    const parsed = saleCancelPayload.safeParse(payload);
    if (!parsed.success) return { status: "rejected", code: "invalid_payload", error: parsed.error.issues[0]?.message ?? "Invalid cancel." };
    const p = parsed.data;
    // After a partial return a whole-sale cancel would refund the returned items a second time.
    if (await saleHasReturns(ctx.storeId, p.sale_id)) return { status: "rejected", code: "has_returns", error: SALE_HAS_RETURNS_MESSAGE };
    const { data, error } = await supabaseAdmin.rpc("pos_cancel_sale", {
      p_store_id: ctx.storeId,
      p_sale_id: p.sale_id,
      p_reason: p.reason,
      p_note: p.note ?? null,
      p_staff_id: ctx.staffId,
      p_actor_name: p.actor_name,
    });
    if (error || !data) {
      return rpcErrorOutcome(error, parsePosDbError(error?.message), cancelOutcome);
    }
    return { status: "applied", result: data };
  },

  // Legal sales invoices (facture): invoice.create, invoice.update.
  ...INVOICE_HANDLERS,

  // Customers, payments, expenses, income and their categories (stage 2).
  ...MONEY_HANDLERS,

  // Generic replay of an allowlisted POS API write (repairs, settings, saved reports, zakat records).
  "api.call": API_CALL_HANDLER,
};
