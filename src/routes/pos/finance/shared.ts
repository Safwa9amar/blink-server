import { mergePersonTotals, type PersonSumRow, type PersonTotals } from "../../../lib/pos-finance";
import { supabaseAdmin } from "../../../lib/supabase";

/** Staff who may use the finance screens (safwanPos ADMIN_REPAIR; the owner always passes). */
export const FINANCE_ROLES = ["manager", "repair"] as const;

export const isUnique = (e: { code?: string } | null) => e?.code === "23505";
export const isForeignKey = (e: { code?: string } | null) => e?.code === "23503";

export const toIso = (v: string) => new Date(v).toISOString();
export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export async function loadPeople(storeId: string): Promise<PersonTotals[]> {
  const { data, error } = await supabaseAdmin.rpc("pos_person_sums", { p_store_id: storeId });
  if (error) throw new Error(error.message);
  return mergePersonTotals((data ?? []) as PersonSumRow[]);
}

/** True when the category belongs to this store. */
export async function categoryInStore(table: "pos_expense_categories" | "pos_income_categories", storeId: string, id: string) {
  const { data } = await supabaseAdmin.from(table).select("id").eq("id", id).eq("store_id", storeId).maybeSingle();
  return !!data;
}
