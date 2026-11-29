import type { Context } from "hono";
import { holdsMerchant, loadPosStore } from "../../../lib/pos-auth";
import { supabaseAdmin } from "../../../lib/supabase";
import type { UserRow } from "../../../types/database";

/** users row by id; "error" when the lookup itself failed (answer 503, never a guess). */
export async function userById(id: string): Promise<UserRow | null | "error"> {
  const { data, error } = await supabaseAdmin.from("users").select("*").eq("id", id).maybeSingle();
  return error ? "error" : ((data as UserRow | null) ?? null);
}

export const unavailable = (c: Context<any>) => c.json({ error: "Service temporarily unavailable, please retry" }, 503);

/**
 * Sign-in gate shared by verify-otp / select-store / handoff / switch-store:
 * the account must hold the merchant role (active or granted) and own `storeId`
 * as an ACTIVE store. Returns the error body to send, or ok.
 */
export async function checkSignIn(user: UserRow, storeId: string) {
  if (!holdsMerchant(user)) {
    return { ok: false as const, status: 403 as const, body: { error: "This account is not a merchant", code: "not_merchant" } };
  }
  const store = await loadPosStore(user.id, storeId);
  if (!store) return { ok: false as const, status: 404 as const, body: { error: "Store not found" } };
  if (store.status !== "active") {
    return { ok: false as const, status: 403 as const, body: { error: "This store is not active yet", code: "store_not_active" } };
  }
  return { ok: true as const };
}

