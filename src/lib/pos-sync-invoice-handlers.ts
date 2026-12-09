// Blink POS offline sync — the invoice.create / invoice.update handlers (payloads and outcome helpers: pos-sync-invoices.ts).
import { resolveNames } from "../routes/pos/customers/shared";
import { effective, type PermissionKey } from "./pos-permissions";
import type { OpHandler } from "./pos-sync";
import { resolveAlias } from "./pos-sync-aliases";
import { INVOICE_COLUMNS, invoiceCreatePayload, invoiceRejection, invoiceUniqueViolation, invoiceUpdateColumns, invoiceUpdatePayload } from "./pos-sync-invoices";
import { supabaseAdmin } from "./supabase";

const KEY: PermissionKey = "till_sell";
const denied = { status: "rejected" as const, code: "pos_role_denied", error: "This staff member cannot issue invoices." };

/** The customer id to store: the alias target of a merged till id, and null when no such customer exists in the store. */
async function knownCustomerId(storeId: string, id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const real = await resolveAlias(storeId, "customer", id);
  const { data, error } = await supabaseAdmin.from("pos_customers").select("id").eq("id", real).eq("store_id", storeId).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? real : null;
}

async function invoiceById(id: string) {
  const { data, error } = await supabaseAdmin.from("pos_invoices").select("id, store_id, sale_id, number").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return (data as { id: string; store_id: string; sale_id: string; number: string } | null) ?? null;
}

export const INVOICE_HANDLERS: Record<string, OpHandler> = {
  /** A sale gets its (one) invoice. Safe to repeat: the invoice id is the key. Race-safe: the unique constraints decide. */
  "invoice.create": async (ctx, payload) => {
    if (ctx.staffRole !== null && !effective({ role: ctx.staffRole, permissions: ctx.staffPermissions }, KEY)) return denied;
    const parsed = invoiceCreatePayload.safeParse(payload);
    if (!parsed.success) return { status: "rejected", code: "invalid_payload", error: parsed.error.issues[0]?.message ?? "Invalid invoice." };
    const p = parsed.data;
    const replay = (inv: { id: string; sale_id: string; number: string }) => ({ status: "applied" as const, result: { invoice_id: inv.id, sale_id: inv.sale_id, number: inv.number, duplicate: true } });

    const existing = await invoiceById(p.invoice_id);
    if (existing) return existing.store_id === ctx.storeId ? replay(existing) : invoiceRejection("invoice.create", "invoice_id_taken", { number: p.number });

    // Sale ids are never re-mapped (only customers / products / categories / suppliers are), so the id is used as sent.
    const { data: sale, error: saleErr } = await supabaseAdmin.from("pos_sales").select("id").eq("id", p.sale_id).eq("store_id", ctx.storeId).maybeSingle();
    if (saleErr) throw new Error(saleErr.message);
    if (!sale) return invoiceRejection("invoice.create", "sale_not_found", { number: p.number, sale_id: p.sale_id });

    const customerId = await knownCustomerId(ctx.storeId, p.customer_id);
    const name = (await resolveNames([ctx.staffId], [ctx.actorUserId]))(ctx.staffId, ctx.actorUserId);
    const { error } = await supabaseAdmin.from("pos_invoices").insert({
      id: p.invoice_id,
      store_id: ctx.storeId,
      sale_id: p.sale_id,
      number: p.number,
      issued_at: p.issued_at,
      customer_id: customerId,
      customer: p.customer,
      payment_mode: p.payment_mode,
      stamp: p.stamp,
      totals: p.totals,
      note: p.note,
      created_by_staff: ctx.staffId,
      created_by_name: name,
    });
    if (error) {
      const code = invoiceUniqueViolation(error);
      if (!code) throw new Error(error.message);
      // The same invoice written a moment ago by a retry of this very op: that is a replay, not a clash.
      const again = await invoiceById(p.invoice_id);
      if (again) return again.store_id === ctx.storeId ? replay(again) : invoiceRejection("invoice.create", "invoice_id_taken", { number: p.number });
      return invoiceRejection("invoice.create", code, { number: p.number, sale_id: p.sale_id });
    }
    return { status: "applied", result: { invoice_id: p.invoice_id, sale_id: p.sale_id, number: p.number, duplicate: false } };
  },

  /** Corrects the buyer details / note / payment mode / stamp of an existing invoice (number, sale and totals never change). */
  "invoice.update": async (ctx, payload) => {
    if (ctx.staffRole !== null && !effective({ role: ctx.staffRole, permissions: ctx.staffPermissions }, KEY)) return denied;
    const parsed = invoiceUpdatePayload.safeParse(payload);
    if (!parsed.success) return { status: "rejected", code: "invalid_payload", error: parsed.error.issues[0]?.message ?? "Invalid invoice." };
    const p = parsed.data;
    const cols = invoiceUpdateColumns(p);
    if (p.customer_id !== undefined) cols.customer_id = await knownCustomerId(ctx.storeId, p.customer_id);
    const { data, error } = await supabaseAdmin
      .from("pos_invoices")
      .update(Object.keys(cols).length ? cols : { updated_at: new Date().toISOString() })
      .eq("id", p.invoice_id)
      .eq("store_id", ctx.storeId)
      .select(INVOICE_COLUMNS)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return invoiceRejection("invoice.update", "invoice_not_found");
    return { status: "applied", result: { invoice_id: p.invoice_id, number: (data as { number: string }).number } };
  },
};
