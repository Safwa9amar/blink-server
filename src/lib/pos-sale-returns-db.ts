// Database helpers for partial returns (migration 20261213130000_pos_sale_returns.sql).
import { supabaseAdmin } from "./supabase";

/**
 * A select failed because a column / table / relationship of the returns migration is not there yet (the migration is
 * applied by hand, possibly after this code is deployed). Model: isMissingColumn in store-packs.ts.
 */
export function isMissingReturnsSchema(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code && ["42703", "42P01", "PGRST200", "PGRST204", "PGRST205"].includes(error.code)) return true;
  return /does not exist|could not find|schema cache/i.test(error.message ?? "");
}

/** The sale has had items returned (so cancelling it as a whole would refund them twice). False when the migration is not applied. */
export async function saleHasReturns(storeId: string, saleId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.from("pos_sales").select("returned_amount").eq("id", saleId).eq("store_id", storeId).maybeSingle();
  if (error) {
    if (isMissingReturnsSchema(error)) return false;
    throw new Error(error.message);
  }
  return Number((data as { returned_amount?: unknown } | null)?.returned_amount ?? 0) > 0;
}

export const SALE_HAS_RETURNS_MESSAGE = "Some items of this sale were already returned. Return the remaining items instead of cancelling the whole sale.";
