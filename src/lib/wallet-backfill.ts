// Moving a rider from the derived balance onto the ledger: one `opening_balance`
// entry (`opening:<user_id>`) holding whatever the derived balance has that the
// ledger has not posted yet, then `backfilled_at` marks the wallet as the
// source of truth. Safe to re-run. Used by the staff backfill and, lazily, by
// the first withdrawal of a rider who was not backfilled yet.
import { riderWalletDerived } from "./dispatch";
import { fetchAllRows } from "./agent-finance";
import { isExtraEntry, type LedgerEntryLite } from "./blink-cash-admin";
import { supabaseAdmin } from "./supabase";
import { walletErrorCode } from "./wallet";

/**
 * The opening entry: what the derived balance holds that the posted entries
 * (excluding the opening itself and the kinds derived never counts) do not.
 */
export function openingAmount(derivedTotal: number, entries: readonly LedgerEntryLite[]) {
  // Same rule as reconciliation (isExtraEntry): staff adjustments, offer bonuses
  // and bonus reversals are not in the derived balance, so they stay on top.
  const posted = entries
    .filter((e) => e.kind !== "opening_balance" && !isExtraEntry(e))
    .reduce((sum, e) => sum + Number(e.amount), 0);
  return Math.round((derivedTotal - posted) * 100) / 100;
}

export interface BackfillResult {
  wallet_id: string;
  opening: number;
  already: boolean;
}

const MAX_ATTEMPTS = 4;

/** What the SQL re-check compares: the non-opening entries (they only ever grow). */
export function postedFingerprint(entries: readonly LedgerEntryLite[]) {
  const rows = entries.filter((e) => e.kind !== "opening_balance");
  return {
    count: rows.length,
    sum: Math.round(rows.reduce((t, e) => t + Number(e.amount), 0) * 100) / 100,
  };
}

/**
 * The opening is computed here (derived total minus what the ledger holds) but
 * POSTED by blink_wallet_post_opening, which — under the wallet lock — checks
 * that the non-opening entries are still the ones this computation saw
 * (count + sum) and only then posts the opening and marks the wallet
 * backfilled, in one transaction. A trip posting in between makes it raise
 * stale_backfill and we recompute (up to MAX_ATTEMPTS).
 */
export async function backfillRider(userId: string): Promise<BackfillResult> {
  // Only creates / reads the wallet row (its lock ends with this call): the
  // consistency check is the SQL function's, under its own lock.
  const { data: locked, error: lockError } = await supabaseAdmin.rpc("blink_wallet_lock", {
    p_user: userId,
    p_role: "rider",
  });
  if (lockError || !locked) throw new Error(`[backfill] wallet lock failed: ${lockError?.message}`);
  const wallet = locked as { id: string; backfilled_at: string | null };
  if (wallet.backfilled_at) return { wallet_id: wallet.id, opening: 0, already: true };

  for (let attempt = 1; ; attempt++) {
    // Entries FIRST, derived second: a posting that lands after the entries
    // were read changes the fingerprint and is caught by the SQL re-check.
    const entries = await fetchAllRows<LedgerEntryLite>((from, to) =>
      supabaseAdmin
        .from("blink_wallet_entries")
        .select("kind, amount, idempotency_key")
        .eq("wallet_id", wallet.id)
        .order("created_at")
        .order("id")
        .range(from, to) as any
    );
    const derived = await riderWalletDerived(userId);
    const opening = openingAmount(derived.total, entries);
    const fp = postedFingerprint(entries);
    const { data, error } = await supabaseAdmin.rpc("blink_wallet_post_opening", {
      p_user: userId,
      p_amount: opening,
      p_expected_count: fp.count,
      p_expected_sum: fp.sum,
    });
    if (!error) {
      const r = (data ?? {}) as { already?: boolean };
      return { wallet_id: wallet.id, opening: r.already ? 0 : opening, already: !!r.already };
    }
    if (walletErrorCode(error) === "stale_backfill" && attempt < MAX_ATTEMPTS) continue;
    throw new Error(`[backfill] opening not posted: ${error.message}`);
  }
}
