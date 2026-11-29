import type { Context } from "hono";
import { supabaseAdmin } from "../../../lib/supabase";
import { mapPurchaseError } from "../../../lib/pos-purchases";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";

/** safwanPos gated suppliers + purchases to every till role (middleware.ts: ALL); the owner always passes. */
export const gate = () => requirePosRole("manager", "cashier", "repair");

/** Who did it — columns on pos_* rows. */
export function actor(c: Context<any>) {
  return { staff_id: getPos(c).staff?.id ?? null, actor_user_id: (c.get("userId") as string | undefined) ?? null };
}

export type Fail = { status: 400 | 404 | 409; error: string; code?: string };

/** supabaseAdmin.rpc with SQL `code:*` exceptions mapped to HTTP errors. */
export async function callRpc<T = any>(name: string, args: Record<string, unknown>): Promise<{ data: T } | { fail: Fail }> {
  const { data, error } = await supabaseAdmin.rpc(name, args);
  if (error) {
    const m = mapPurchaseError(error.message);
    if (m) return { fail: { status: m.status, error: m.message, code: m.code } };
    return { fail: { status: 400, error: error.message } };
  }
  return { data: data as T };
}

export const PO_SELECT = "*, items:pos_purchase_order_items(*)";

export async function loadPurchaseOrder(storeId: string, id: string) {
  const { data } = await supabaseAdmin
    .from("pos_purchase_orders")
    .select(PO_SELECT)
    .eq("id", id)
    .eq("store_id", storeId)
    .order("created_at", { referencedTable: "pos_purchase_order_items" })
    .maybeSingle();
  return data as any | null;
}

/** ISO timestamp for a date-only or full ISO input; null stays null. */
export const toTimestamp = (d: string | null | undefined) => (d ? new Date(d).toISOString() : null);
