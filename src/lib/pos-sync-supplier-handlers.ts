// Blink POS offline sync — supplier, supplier payment, purchase order and direct purchase handlers (stage 3B).
// Each calls the same code as its online endpoint (the pos_* SQL functions through the *_offline wrappers of
// 20261210120000_pos_offline_suppliers.sql, or the same table writes). Registered by spreading SUPPLIER_SYNC_HANDLERS
// into SYNC_HANDLERS. Suppliers and purchases are open to every role, as the online endpoints are (`gate()`).
// Payloads and rules are pure and live in pos-sync-suppliers.ts and pos-sync-purchases.ts.
import { toColumns } from "../routes/pos/suppliers/crud";
import { toTimestamp } from "../routes/pos/suppliers/shared";
import { notifyLowStock } from "./low-stock";
import { orderTotal } from "./pos-purchases";
import { paymentArg, paymentProblem } from "./pos-purchase-lookup";
import type { OpHandler, OpOutcome } from "./pos-sync";
import { mapLineProductIds, recordAlias, resolveAlias } from "./pos-sync-aliases";
import { conflictOutcome, rejectWithIssue } from "./pos-sync-catalog";
import { splitEdit, unchangedSince } from "./pos-sync-merge";
import {
  directCreatePayload,
  directDeletePayload,
  poCreatePayload,
  poDeletePayload,
  poReceivePayload,
  receiveRefusalText,
  rpcRefusal,
} from "./pos-sync-purchases";
import {
  overpaidIssue,
  paymentCreatePayload,
  paymentDeletePayload,
  paymentUpdatePayload,
  planPaymentEdit,
  SUPPLIER_FIELD_KINDS,
  supplierCreateOutcome,
  supplierCreatePayload,
  type SupplierCreateResult,
  supplierDeletePayload,
  supplierFieldValues,
  supplierUpdatePayload,
} from "./pos-sync-suppliers";
import { supabaseAdmin } from "./supabase";

async function supplierName(storeId: string, supplierId: string): Promise<string> {
  const { data } = await supabaseAdmin.from("pos_suppliers").select("name").eq("id", supplierId).eq("store_id", storeId).maybeSingle();
  return (data?.name as string | undefined) ?? "";
}

/** Applied, or `review` with the "paid more than owed" item when the balance went below zero. */
async function paidOutcome(storeId: string, supplierId: string, balance: unknown, result: Record<string, unknown>): Promise<OpOutcome> {
  const b = Number(balance ?? 0);
  if (b >= 0) return { status: "applied", result: { ...result, balance: b } };
  const issue = overpaidIssue(await supplierName(storeId, supplierId), b, supplierId)!;
  return { status: "review", result: { ...result, balance: b }, issues: [issue] };
}

export const SUPPLIER_SYNC_HANDLERS: Record<string, OpHandler> = {
  /** A supplier made on a till. Same name as an existing one: merged into it (alias + info). */
  "supplier.create": async (ctx, payload) => {
    const parsed = supplierCreatePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "supplier.create", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid supplier.");
    const { supplier_id, ...body } = parsed.data;
    // Create-or-merge by name, under a per-store lock, in ONE SQL function (two tills cannot both miss each other).
    const { data, error } = await supabaseAdmin.rpc("pos_supplier_create_offline", { p_store_id: ctx.storeId, p_supplier_id: supplier_id, p_cols: toColumns(body) });
    if (error || !data) {
      const refused = rpcRefusal(ctx.opId, "supplier.create", error?.message, { name: body.name }, error?.code);
      if (refused) return refused;
      throw new Error(error?.message ?? "pos_supplier_create_offline returned nothing");
    }
    return supplierCreateOutcome(data as SupplierCreateResult, body.name);
  },

  /** Field-by-field edit, as for products: a field somebody else changed meanwhile keeps the server value and is listed. */
  "supplier.update": async (ctx, payload) => {
    const parsed = supplierUpdatePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "supplier.update", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid edit.");
    const id = await resolveAlias(ctx.storeId, "supplier", parsed.data.supplier_id);
    const { data: row, error: readErr } = await supabaseAdmin.from("pos_suppliers").select("*").eq("id", id).eq("store_id", ctx.storeId).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!row) return rejectWithIssue(ctx.opId, "supplier.update", "supplier_not_found", "The supplier was deleted before this edit arrived.", { entity_id: id });
    const split = splitEdit(SUPPLIER_FIELD_KINDS, supplierFieldValues(row), parsed.data.base, parsed.data.changes as Record<string, unknown>);
    if (Object.keys(split.apply).length) {
      const { error } = await supabaseAdmin.from("pos_suppliers").update(toColumns(split.apply as Record<string, unknown>)).eq("id", id).eq("store_id", ctx.storeId);
      if (error) {
        if (error.code?.startsWith("22")) return rejectWithIssue(ctx.opId, "supplier.update", "update_failed", "The supplier could not be saved.", { entity_id: id, title: row.name });
        throw new Error(error.message);
      }
    }
    return conflictOutcome("supplier", { id, title: row.name as string }, split.conflicts, [...Object.keys(split.apply), ...split.same]);
  },

  /** Delete only when nothing the till knew changed and no order uses the supplier. */
  "supplier.delete": async (ctx, payload) => {
    const parsed = supplierDeletePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "supplier.delete", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid delete.");
    const id = await resolveAlias(ctx.storeId, "supplier", parsed.data.supplier_id);
    const { data: row, error: readErr } = await supabaseAdmin.from("pos_suppliers").select("*").eq("id", id).eq("store_id", ctx.storeId).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!row) return { status: "applied", result: { already_gone: true } };
    const same = unchangedSince(SUPPLIER_FIELD_KINDS, supplierFieldValues(row), parsed.data.base as Record<string, unknown>);
    if (!same.ok) {
      return rejectWithIssue(ctx.opId, "supplier.delete", "changed_since", "The supplier was changed by someone else, so it was not deleted.", {
        entity: "supplier",
        entity_id: id,
        title: row.name,
        fields: same.fields,
      });
    }
    const { error } = await supabaseAdmin.from("pos_suppliers").delete().eq("id", id).eq("store_id", ctx.storeId);
    if (error) {
      if (error.code === "23503") return rejectWithIssue(ctx.opId, "supplier.delete", "supplier_in_use", "This supplier has purchase orders, so it cannot be deleted.", { entity_id: id, title: row.name });
      throw new Error(error.message);
    }
    return { status: "applied", result: { deleted: id } };
  },

  /** A payment made on a till: its id is kept, the balance goes down, dated when it happened (pos_supplier_payment_offline). */
  "supplier.payment.create": async (ctx, payload) => {
    const parsed = paymentCreatePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "supplier.payment.create", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid payment.");
    const p = parsed.data;
    const supplierId = await resolveAlias(ctx.storeId, "supplier", p.supplier_id);
    const { data, error } = await supabaseAdmin.rpc("pos_supplier_payment_offline", {
      p_store: ctx.storeId,
      p_op: ctx.opId,
      p_payment_id: p.payment_id,
      p_supplier: supplierId,
      p_amount: p.amount,
      p_notes: p.notes ?? null,
      p_at: ctx.occurredAt,
      p_staff: ctx.staffId,
      p_actor: ctx.actorUserId,
    });
    if (error || !data) {
      const refused = rpcRefusal(ctx.opId, "supplier.payment.create", error?.message, { entity_id: supplierId }, error?.code);
      if (refused) return refused;
      throw new Error(error?.message ?? "pos_supplier_payment_offline returned nothing");
    }
    const res = data as { duplicate: boolean; balance?: number };
    if (res.duplicate) return { status: "applied", result: { duplicate: true } };
    return paidOutcome(ctx.storeId, supplierId, res.balance, { payment_id: p.payment_id });
  },

  /** An edit of a payment is an absolute amount, applied under the supplier lock by the live function: repeat-safe. */
  "supplier.payment.update": async (ctx, payload) => {
    const parsed = paymentUpdatePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "supplier.payment.update", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid payment.");
    const p = parsed.data;
    const { data: pay, error: readErr } = await supabaseAdmin.from("pos_supplier_payments").select("supplier_id, amount, notes").eq("id", p.payment_id).eq("store_id", ctx.storeId).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!pay) return rejectWithIssue(ctx.opId, "supplier.payment.update", "payment_not_found", "The payment was deleted before this edit arrived.", { entity_id: p.payment_id });
    // The till says what it saw: if someone changed the payment since, the server value stays and the owner decides.
    const clash = planPaymentEdit(pay, p.base).map((c) => ({ ...c, mine: c.field === "amount" ? p.amount : (p.notes ?? null) }));
    if (clash.length) {
      return conflictOutcome("supplier_payment", { id: p.payment_id, title: await supplierName(ctx.storeId, pay.supplier_id as string) }, clash, []);
    }
    const { data, error } = await supabaseAdmin.rpc("pos_supplier_payment_save", {
      p_store_id: ctx.storeId,
      p_supplier_id: pay.supplier_id,
      p_payment_id: p.payment_id,
      p_amount: p.amount,
      p_notes: p.notes ?? null,
      p_staff_id: ctx.staffId,
      p_actor: ctx.actorUserId,
    });
    if (error || !data) {
      const refused = rpcRefusal(ctx.opId, "supplier.payment.update", error?.message, { entity_id: p.payment_id }, error?.code);
      if (refused) return refused;
      throw new Error(error?.message ?? "pos_supplier_payment_save returned nothing");
    }
    return paidOutcome(ctx.storeId, pay.supplier_id as string, (data as { balance: number }).balance, { payment_id: p.payment_id });
  },

  "supplier.payment.delete": async (ctx, payload) => {
    const parsed = paymentDeletePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "supplier.payment.delete", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid delete.");
    const { error } = await supabaseAdmin.rpc("pos_supplier_payment_delete", { p_store_id: ctx.storeId, p_payment_id: parsed.data.payment_id });
    if (error) {
      if (/code:payment_not_found/.test(error.message)) return { status: "applied", result: { already_gone: true } };
      const refused = rpcRefusal(ctx.opId, "supplier.payment.delete", error.message, { entity_id: parsed.data.payment_id }, error.code);
      if (refused) return refused;
      throw new Error(error.message);
    }
    return { status: "applied", result: { deleted: parsed.data.payment_id } };
  },

  /** A purchase order made on a till; optionally received now and paid, in one transaction (the online "received now"). */
  "po.create": async (ctx, payload) => {
    const parsed = poCreatePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "po.create", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid order.");
    const p = parsed.data;
    if (p.receive_now && paymentProblem(p.payment, orderTotal(p.items))) {
      return rejectWithIssue(ctx.opId, "po.create", "invalid_amount", "Amount must be positive and not more than the order total.", { entity_id: p.po_id });
    }
    let expected: string | null;
    try {
      expected = toTimestamp(p.expected_delivery_date);
    } catch {
      return rejectWithIssue(ctx.opId, "po.create", "invalid_payload", "The expected delivery date is not a date.", { entity_id: p.po_id });
    }
    const supplierId = await resolveAlias(ctx.storeId, "supplier", p.supplier_id);
    const items = await mapLineProductIds(ctx.storeId, p.items);
    const { data, error } = await supabaseAdmin.rpc("pos_po_create_offline", {
      p_store: ctx.storeId,
      p_op: ctx.opId,
      p_po_id: p.po_id,
      p_supplier: supplierId,
      p_at: ctx.occurredAt,
      p_expected: expected,
      p_notes: p.notes ?? null,
      p_items: items,
      p_receive_now: !!p.receive_now,
      p_payment: p.receive_now ? paymentArg(p.payment) : null,
      p_staff: ctx.staffId,
      p_actor: ctx.actorUserId,
      p_payment_id: p.receive_now && p.payment ? (p.payment_id ?? null) : null,
    });
    if (error || !data) {
      const refused = rpcRefusal(ctx.opId, "po.create", error?.message, { entity_id: p.po_id, supplier_id: supplierId }, error?.code);
      if (refused) return refused;
      throw new Error(error?.message ?? "pos_po_create_offline returned nothing");
    }
    const res = data as { duplicate: boolean; balance?: number; payment_id?: string | null };
    if (res.duplicate) return { status: "applied", result: { duplicate: true } };
    // Paid more than owed can only happen when the order was received now (nothing is charged before).
    if (p.receive_now) return paidOutcome(ctx.storeId, supplierId, res.balance, { po_id: p.po_id, payment_id: res.payment_id ?? null });
    return { status: "applied", result: { po_id: p.po_id } };
  },

  /** Stock received is a fact: a new batch dated when it arrived. Refused (and listed) only when the order cannot take it. */
  "po.receive": async (ctx, payload) => {
    const parsed = poReceivePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "po.receive", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid receipt.");
    const p = parsed.data;
    const lines = await mapLineProductIds(ctx.storeId, p.lines);
    const { data, error } = await supabaseAdmin.rpc("pos_po_receive_offline", { p_store: ctx.storeId, p_op: ctx.opId, p_po: p.po_id, p_lines: lines, p_at: ctx.occurredAt });
    if (error || !data) {
      const m = /code:([a-z_]+)(?::(.*))?/.exec(error?.message ?? "");
      if (m && m[1] === "over_receive") {
        // Two tills booking the same delivery is the usual cause: say so.
        return rejectWithIssue(ctx.opId, "po.receive", "over_receive", receiveRefusalText("over_receive", m[2] ?? null), { entity_id: p.po_id, arg: m[2] ?? null });
      }
      const refused = rpcRefusal(ctx.opId, "po.receive", error?.message, { entity_id: p.po_id }, error?.code);
      if (refused) return refused;
      throw new Error(error?.message ?? "pos_po_receive_offline returned nothing");
    }
    const res = data as { duplicate: boolean; balance?: number };
    return { status: "applied", result: res.duplicate ? { duplicate: true } : { balance: res.balance } };
  },

  /** Only a pending order with nothing received can be deleted (the live function checks). */
  "po.delete": async (ctx, payload) => {
    const parsed = poDeletePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "po.delete", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid delete.");
    const { error } = await supabaseAdmin.rpc("pos_purchase_order_delete", { p_store_id: ctx.storeId, p_po_id: parsed.data.po_id });
    if (error) {
      if (/code:po_not_found/.test(error.message)) return { status: "applied", result: { already_gone: true } };
      const refused = rpcRefusal(ctx.opId, "po.delete", error.message, { entity_id: parsed.data.po_id }, error.code);
      if (refused) return refused;
      throw new Error(error.message);
    }
    return { status: "applied", result: { deleted: parsed.data.po_id } };
  },

  "directPurchase.create": async (ctx, payload) => {
    const parsed = directCreatePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "directPurchase.create", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid purchase.");
    const p = parsed.data;
    const items = await mapLineProductIds(ctx.storeId, p.items);
    const { data, error } = await supabaseAdmin.rpc("pos_direct_purchase_offline", {
      p_store: ctx.storeId,
      p_op: ctx.opId,
      p_id: p.purchase_id,
      p_vendor: p.vendor_name ?? null,
      p_notes: p.notes ?? null,
      p_items: items,
      p_at: ctx.occurredAt,
      p_staff: ctx.staffId,
      p_actor: ctx.actorUserId,
    });
    if (error || !data) {
      const refused = rpcRefusal(ctx.opId, "directPurchase.create", error?.message, { entity_id: p.purchase_id }, error?.code);
      if (refused) return refused;
      throw new Error(error?.message ?? "pos_direct_purchase_offline returned nothing");
    }
    const res = data as { duplicate: boolean };
    return { status: "applied", result: res.duplicate ? { duplicate: true } : { purchase_id: p.purchase_id } };
  },

  /** Undoing a purchase only works while its stock is still on the shelf (the live function checks). Otherwise refused and listed. */
  "directPurchase.delete": async (ctx, payload) => {
    const parsed = directDeletePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "directPurchase.delete", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid delete.");
    const { data, error } = await supabaseAdmin.rpc("pos_direct_purchase_delete", { p_store_id: ctx.storeId, p_id: parsed.data.purchase_id });
    if (error) {
      if (/code:purchase_not_found/.test(error.message)) return { status: "applied", result: { already_gone: true } };
      const refused = rpcRefusal(ctx.opId, "directPurchase.delete", error.message, { entity_id: parsed.data.purchase_id }, error.code);
      if (refused) return refused;
      throw new Error(error.message);
    }
    // Reversing the stock-in lowers stock: the same alert path as a sale.
    await notifyLowStock(ctx.storeId, ((data ?? []) as { product_id: string; before: number }[]).map((x) => ({ productId: x.product_id, before: Number(x.before) })));
    return { status: "applied", result: { deleted: parsed.data.purchase_id } };
  },
};
