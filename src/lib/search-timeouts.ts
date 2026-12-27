// Courier requests and rides no rider took in time are canceled (canceled_by
// system, cancel_reason no_rider) and the customer is told, so the app stops
// searching. Driven by POST /cron/search-timeouts every minute (alias:
// /cron/courier-timeouts), and lazily by GET /orders and GET /orders/{id} so
// the customer's screen moves on even without the cron.
// Rules: isCourierSearchExpired (20 min, src/lib/courier.ts),
// isRideSearchExpired (10 min, src/lib/ride.ts) and isStoreSearchExpired
// (20 min, src/lib/store-timeouts.ts). The coupon of a request that
// never found a rider goes back to the customer (src/lib/cash-jobs.ts).
import { releasesCoupon } from "./cash-jobs";
import { releaseCoupon } from "./coupons";
import { COURIER_SEARCH_TIMEOUT_MS, isCourierSearchExpired, NO_RIDER_REASON } from "./courier";
import { notifyCourier, notifyCustomer, notifyRide } from "./dispatch";
import { isRideSearchExpired, RIDE_SEARCH_TIMEOUT_MS } from "./ride";
import { settleOrderPayment } from "./order-payments";
import { ACCEPT_GRACE_MS, CLEAR_OFFER, RIDER_OFFER_TTL_MS } from "./rider-offer";
import { isStoreSearchExpired, STORE_SEARCH_TIMEOUT_MS } from "./store-timeouts";
import { supabaseAdmin } from "./supabase";
import { orderRef } from "../routes/merchant/shared";

type Row = Record<string, any>;

/** Order types with a search window, and how long it is. */
const SEARCH_WINDOWS = [
  { type: "courier", timeoutMs: COURIER_SEARCH_TIMEOUT_MS },
  { type: "ride", timeoutMs: RIDE_SEARCH_TIMEOUT_MS },
  { type: "merchant", timeoutMs: STORE_SEARCH_TIMEOUT_MS },
  { type: "shopper", timeoutMs: STORE_SEARCH_TIMEOUT_MS },
] as const;
/** Rows scanned per type and run. */
const BATCH = 200;

/** An unclaimed order of any type past its search window. */
export const isSearchExpired = (o: Row, now = Date.now()) =>
  isCourierSearchExpired(o, now) || isRideSearchExpired(o, now) || isStoreSearchExpired(o, now);

/** Trilingual "no rider" copy for a store order (courier/ride have their own). */
const storeNoRiderCopy = (ref: string) => ({
  en: { title: "No rider available", description: `Nobody could take order ${ref}, so it was canceled. Please try again.` },
  fr: { title: "Aucun livreur disponible", description: `Aucun livreur n'a pu prendre la commande ${ref}, elle a été annulée. Veuillez réessayer.` },
  ar: { title: "لا يوجد سائق متاح", description: `لم يتمكن أي سائق من أخذ الطلب ${ref}، فتم إلغاؤه. يرجى المحاولة مجددًا.` },
});

/**
 * Cancel one expired request. Conditional on it still being unclaimed, so a
 * rider accepting meanwhile wins. Returns the canceled row, or null.
 */
export async function expireSearchingOrder(o: Row, now = Date.now()): Promise<Row | null> {
  if (!isSearchExpired(o, now)) return null;
  const { data } = await supabaseAdmin
    .from("orders")
    .update({
      status: "canceled",
      canceled_at: new Date(now).toISOString(),
      canceled_by: "system",
      cancel_reason: NO_RIDER_REASON,
      ...CLEAR_OFFER,
    })
    .eq("id", o.id)
    .eq("status", "searching")
    .is("rider_id", null)
    .select()
    .maybeSingle();
  if (!data) return null;
  const row = data as { id: string; customer_id: string; type: string; coupon_id: string | null };
  // A Blink Cash request nobody took: its reserved fare goes back to the customer.
  await settleOrderPayment(row.id, data as { status: string; payment_method: string });
  if (releasesCoupon(row, { by: "system", reason: NO_RIDER_REASON, fromStatus: "searching" })) {
    await releaseCoupon(row.coupon_id!, row.id);
  }
  if (row.type === "ride") await notifyRide(row, { kind: "no_rider" });
  else if (row.type === "courier") await notifyCourier(row, { kind: "no_rider" });
  else {
    const { en, fr, ar } = storeNoRiderCopy(orderRef(row.id));
    await notifyCustomer(row.customer_id, en, fr, ar);
  }
  return data;
}

/**
 * One query per type, shaped like its partial index (idx_orders_courier_searching
 * / idx_orders_ride_searching: type, searching, no rider, by created_at) and
 * with the whole live-at rule in SQL — created_at, scheduled_at and
 * accepted_at all past the window — so the oldest expired rows come first and
 * rows not yet expired (a scheduled or re-dropped request) can't fill the
 * batch and starve the rest. isSearchExpired re-checks each row.
 *
 * Also clears rider-offer columns past TTL + grace, which otherwise linger on
 * store orders forever (the handshake is only checked lazily on read).
 */
export async function processSearchTimeouts(now = Date.now()) {
  let checked = 0;
  let canceled = 0;
  const errors: string[] = [];
  for (const { type, timeoutMs } of SEARCH_WINDOWS) {
    const cutoff = new Date(now - timeoutMs).toISOString();
    const { data, error } = await supabaseAdmin
      .from("orders")
      .select("id, customer_id, type, status, rider_id, created_at, scheduled_at, accepted_at")
      .eq("type", type)
      .eq("status", "searching")
      .is("rider_id", null)
      .lt("created_at", cutoff)
      .or(`and(or(scheduled_at.is.null,scheduled_at.lt.${cutoff}),or(accepted_at.is.null,accepted_at.lt.${cutoff}))`)
      .order("created_at", { ascending: true })
      .limit(BATCH);
    if (error) {
      errors.push(`${type}: ${error.message}`);
      continue;
    }
    checked += data?.length ?? 0;
    for (const o of data ?? []) {
      if (await expireSearchingOrder(o, now)) canceled++;
    }
  }
  // Expired targeted offers don't block pool claims (isHeld is time-based), but
  // leaving offered_* set makes the merchant screen show "waiting for rider" forever.
  const { data: cleared, error: offerError } = await supabaseAdmin
    .from("orders")
    .update(CLEAR_OFFER)
    .eq("status", "searching")
    .lt("offered_at", new Date(now - RIDER_OFFER_TTL_MS - ACCEPT_GRACE_MS).toISOString())
    .select("id");
  if (offerError) errors.push(`offers: ${offerError.message}`);
  const result = { checked, canceled, clearedOffers: cleared?.length ?? 0 };
  return errors.length ? { ...result, error: errors.join("; ") } : result;
}

/** In-process variant of the cron (ENABLE_INPROCESS_CRON hosts only). */
export function startSearchTimeoutsCron() {
  const timer = setInterval(() => {
    processSearchTimeouts().catch((e) => console.error("[cron] search timeouts failed", (e as Error).message));
  }, 60_000);
  timer.unref?.();
}
