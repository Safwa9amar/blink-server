// Staff re-check of ONE open Flexy order: ask Chargily, settle (same code as the cron / POS refresh).
// Shared by POST /blink-cash/admin/flexy/orders/{id}/refresh and the staff MCP tool.
import { FLEXY_ORDER_COLS, flexyEnabled, refreshOrder, type FlexyOrderRow } from "./flexy-orders";
import { supabaseAdmin } from "./supabase";

export type StaffRefreshResult =
  | { ok: false; status: 404 | 503; error: string }
  | { ok: true; before: FlexyOrderRow; after: FlexyOrderRow };

/** An order can be refreshed only while the provider has not given a final answer. */
export const isOpenFlexyStatus = (status: string) => status === "pending" || status === "unknown";

export async function loadFlexyOrderForStaff(id: string): Promise<FlexyOrderRow | null> {
  const { data } = await supabaseAdmin.from("flexy_orders").select(FLEXY_ORDER_COLS).eq("id", id).maybeSingle();
  return (data as FlexyOrderRow | null) ?? null;
}

export async function staffRefreshFlexyOrder(id: string): Promise<StaffRefreshResult> {
  if (!flexyEnabled()) return { ok: false, status: 503, error: "flexy_unavailable" };
  const before = await loadFlexyOrderForStaff(id);
  if (!before) return { ok: false, status: 404, error: "Order not found" };
  const after = await refreshOrder(before);
  return { ok: true, before, after };
}
