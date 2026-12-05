// Blink POS offline sync — "Keep mine" on an edit_conflict review item: write the till's values over the server's.
import { updateProduct, type ProductInput } from "../routes/pos/catalog/product-ops";
import { loadProduct } from "../routes/pos/catalog/shared";
import { toColumns } from "../routes/pos/suppliers/crud";
import { productChangesSchema } from "./pos-sync-catalog";
import { supplierChangesSchema } from "./pos-sync-suppliers";
import { supabaseAdmin } from "./supabase";

export type MineResult = { ok: true; entity: "product" | "supplier"; entityId: string; values: Record<string, unknown> } | { ok: false; error: string };

/** What an open edit_conflict item says the person had typed. */
export function mineFromIssue(issue: { kind: string; resolved_at: string | null; details: Record<string, unknown> | null }): MineResult {
  if (issue.kind !== "edit_conflict") return { ok: false, error: "This item has nothing to keep." };
  if (issue.resolved_at) return { ok: false, error: "This item was already checked." };
  const d = issue.details ?? {};
  if (d.entity === "supplier_payment") return { ok: false, error: "Keeping your version is not supported for supplier payments. Edit the payment from the supplier's page." };
  const entity = d.entity === "product" || d.entity === "supplier" ? d.entity : null;
  const entityId = typeof d.entity_id === "string" ? d.entity_id : null;
  const fields = Array.isArray(d.fields) ? (d.fields as { field?: string; mine?: unknown }[]) : [];
  if (!entity || !entityId || !fields.length) return { ok: false, error: "This item cannot be applied." };
  return { ok: true, entity, entityId, values: Object.fromEntries(fields.filter((f) => typeof f.field === "string").map((f) => [f.field as string, f.mine])) };
}

/** The product values of a "keep mine", checked like an edit; an error message when they cannot be written. */
export function mineProductValues(values: Record<string, unknown>): { ok: true; values: ProductInput } | { ok: false; error: string } {
  const parsed = productChangesSchema.safeParse(values);
  return parsed.success ? { ok: true, values: parsed.data as ProductInput } : { ok: false, error: parsed.error.issues[0]?.message ?? "These values cannot be applied." };
}

/** Applies the till's values to a product through the online update code (so the online price still goes to review). */
export async function keepMineProduct(storeId: string, userId: string, productId: string, values: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
  const checked = mineProductValues(values);
  if (!checked.ok) return checked;
  const existing = await loadProduct(storeId, productId);
  if (!existing) return { ok: false, error: "The product no longer exists." };
  const r = await updateProduct({ storeId, userId }, existing, checked.values);
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/** Applies the till's values to a supplier (the same column write as the online edit; the balance cannot be among them). */
export async function keepMineSupplier(storeId: string, supplierId: string, values: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
  const parsed = supplierChangesSchema.safeParse(values);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "These values cannot be applied." };
  const { data, error } = await supabaseAdmin.from("pos_suppliers").update(toColumns(parsed.data)).eq("id", supplierId).eq("store_id", storeId).select("id").maybeSingle();
  if (error) return { ok: false, error: "The supplier could not be saved." };
  return data ? { ok: true } : { ok: false, error: "The supplier no longer exists." };
}
