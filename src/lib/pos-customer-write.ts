// The one place that turns customer form values into pos_customers columns and decides whether a
// customer may be deleted. Used by the online routes (routes/pos/customers/crud.ts) and by the
// offline operations (pos-sync-money-handlers.ts), so both apply the same rules.
import { findBlinkUserId } from "../routes/pos/customers/shared";
import { blankToNull, round2 } from "./pos-customers";
import { supabaseAdmin } from "./supabase";

export interface CustomerFields {
  name?: string;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  nif?: string | null;
  nis?: string | null;
  rc?: string | null;
  ai?: string | null;
  credit_limit?: number | null;
}

/** Stored beside the phone: its last 9 digits (null when there are none). */
export const phoneKeyOf = (phone: string | null): string | null => (phone ? phone.replace(/\D/g, "").slice(-9) || null : null);

/** The columns to write for the fields given (a field left out is left alone). */
export async function customerColumns(f: CustomerFields): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  if (f.name !== undefined) out.name = f.name;
  if (f.email !== undefined) out.email = blankToNull(f.email);
  if (f.address !== undefined) out.address = blankToNull(f.address);
  if (f.nif !== undefined) out.nif = blankToNull(f.nif);
  if (f.nis !== undefined) out.nis = blankToNull(f.nis);
  if (f.rc !== undefined) out.rc = blankToNull(f.rc);
  if (f.ai !== undefined) out.ai = blankToNull(f.ai);
  if (f.credit_limit !== undefined) out.credit_limit = f.credit_limit === null ? null : round2(f.credit_limit);
  if (f.phone !== undefined) {
    const phone = blankToNull(f.phone);
    out.phone = phone;
    out.phone_key = phoneKeyOf(phone);
    out.blink_user_id = await findBlinkUserId(phone);
  }
  return out;
}

export type DeleteVerdict = { ok: true } | { ok: false; code: "not_found" | "has_balance" | "has_history"; message: string };

/** May this customer be deleted? Same checks as DELETE /pos/customers/{id}. */
export async function customerDeleteVerdict(storeId: string, id: string): Promise<DeleteVerdict> {
  const { data: customer } = await supabaseAdmin.from("pos_customers").select("id, balance").eq("id", id).eq("store_id", storeId).maybeSingle();
  if (!customer) return { ok: false, code: "not_found", message: "Customer not found or access denied." };
  if (round2(Number(customer.balance ?? 0)) !== 0) {
    return { ok: false, code: "has_balance", message: "Cannot delete customer with an outstanding balance." };
  }
  // Sales / repairs would be orphaned (their FK is set-null) — keep the history attached instead.
  const [sales, repairs] = await Promise.all([
    supabaseAdmin.from("pos_sales").select("id", { count: "exact", head: true }).eq("store_id", storeId).eq("customer_id", id),
    supabaseAdmin.from("pos_repair_jobs").select("id", { count: "exact", head: true }).eq("store_id", storeId).eq("customer_id", id),
  ]);
  if ((sales.count ?? 0) > 0 || (repairs.count ?? 0) > 0) {
    return { ok: false, code: "has_history", message: "Cannot delete customer with existing sales." };
  }
  return { ok: true };
}
