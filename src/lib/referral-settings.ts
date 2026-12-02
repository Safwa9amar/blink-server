// Referral programme settings (staff-editable, singleton row in referral_settings).
// Until the growth_admin migration is applied the table is missing: every read
// falls back to the original constants (500 / 500 / 1000, enabled), so the live
// app behaves exactly as before.
import { supabaseAdmin } from "./supabase";

export type ReferralSettings = {
  reward_amount: number;
  discount_amount: number;
  min_order: number;
  enabled: boolean;
};

export const DEFAULT_REFERRAL_SETTINGS: ReferralSettings = {
  reward_amount: 500,
  discount_amount: 500,
  min_order: 1000,
  enabled: true,
};

type Row = Record<string, unknown> | null | undefined;

const num = (v: unknown, fallback: number) => {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** Row (or nothing) to settings; any missing/invalid field uses the default. */
export function resolveReferralSettings(row: Row): ReferralSettings {
  const d = DEFAULT_REFERRAL_SETTINGS;
  if (!row) return { ...d };
  return {
    reward_amount: num(row.reward_amount, d.reward_amount),
    discount_amount: num(row.discount_amount, d.discount_amount),
    min_order: num(row.min_order, d.min_order),
    enabled: typeof row.enabled === "boolean" ? row.enabled : d.enabled,
  };
}

/** True when PostgREST/Postgres says the table (or a column of it) doesn't exist yet. */
export function isMissingRelation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return (
    error.code === "42P01" ||
    error.code === "42703" ||
    error.code === "PGRST205" ||
    error.code === "PGRST204" ||
    /does not exist|schema cache/i.test(error.message ?? "")
  );
}

const TTL_MS = 15_000;
let cache: { at: number; value: ReferralSettings } | null = null;

export function clearReferralSettingsCache() {
  cache = null;
}

/** Current settings; never throws (a failed read falls back to the defaults). */
export async function getReferralSettings(): Promise<ReferralSettings> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
  const { data, error } = await supabaseAdmin
    .from("referral_settings")
    .select("reward_amount, discount_amount, min_order, enabled")
    .eq("id", true)
    .maybeSingle();
  if (error && !isMissingRelation(error)) {
    // Transient failure: use the defaults but don't cache them.
    console.error("[referrals] settings read failed", error.message);
    return { ...DEFAULT_REFERRAL_SETTINGS };
  }
  const value = resolveReferralSettings(error ? null : data);
  cache = { at: Date.now(), value };
  return value;
}
