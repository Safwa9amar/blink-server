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


// ─── Shared sign-in outcome (verify-otp, oauth, onboarding) ──────────
import type { z } from "../../../openapi";
import { isAuthOutage } from "../../../lib/auth-outage";
import { createPosSession, listPosStores, onboardingPrefill, onboardingStep, signOnboardToken, signPickToken } from "../../../lib/pos-auth";
import type { PosVerifyOtpResponse } from "../../../validators/pos-auth";

export type PosOutcome = z.infer<typeof PosVerifyOtpResponse>;
/** The bits of a Supabase auth user the outcome needs. */
export interface AuthIdentity {
  id: string;
  phone?: string | null;
  email?: string | null;
  user_metadata?: Record<string, any> | null;
}

/** Supabase auth user by id; "error" when Supabase is unreachable. */
export async function authUserById(id: string): Promise<AuthIdentity | null | "error"> {
  const { data, error } = await supabaseAdmin.auth.admin.getUserById(id);
  if (error) return isAuthOutage(error) || (error.status ?? 500) >= 500 ? "error" : null;
  return data.user ?? null;
}

/**
 * Where a verified identity goes next: tokens (one active store), a store
 * picker (several), or onboarding (no merchant account / no store / nothing
 * active yet). "error" = a lookup failed (answer 503).
 */
export async function signInOutcome(identity: AuthIdentity, userAgent?: string | null): Promise<PosOutcome | "error"> {
  const row = await userById(identity.id);
  if (row === "error") return "error";
  const stores = row ? await listPosStores(row.id) : [];
  const step = onboardingStep(row, stores);
  if (step) {
    return {
      needs_store: false,
      needs_onboarding: true,
      onboarding_token: signOnboardToken(identity.id),
      onboarding: { ...step, prefill: onboardingPrefill(row, identity), stores },
    };
  }
  if (stores.length > 1) return { needs_store: true, pick_token: signPickToken(identity.id), stores };
  const tokens = await createPosSession(identity.id, stores[0].id, userAgent);
  if (!tokens) return "error";
  return { needs_store: false, tokens };
}
