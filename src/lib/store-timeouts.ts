// Timeouts for store orders (merchant / shopper), mirroring courier and ride
// search windows in src/lib/search-timeouts.ts and the store-pending handover
// in src/lib/bundle-timeouts.ts. Kept pure so the rules are unit-testable.
import { BUNDLE_STORE_TIMEOUT_MS } from "./bundle";
import { COURIER_SEARCH_TIMEOUT_MS } from "./courier";

type Row = Record<string, any>;

/** How long an unclaimed store order stays in the rider pool. */
export const STORE_SEARCH_TIMEOUT_MS = COURIER_SEARCH_TIMEOUT_MS;

const time = (v: unknown) => (typeof v === "string" && v ? new Date(v).getTime() || 0 : 0);

/**
 * When a store order went live for riders: created, its scheduled time once
 * later, or accepted_at when a rider dropped it back into the pool.
 */
export function storeSearchLiveAt(o: Row): number {
  return Math.max(time(o.created_at), time(o.scheduled_at), time(o.accepted_at));
}

/** An unclaimed merchant / shopper order searching past its window. */
export function isStoreSearchExpired(o: Row, now = Date.now()): boolean {
  return (
    (o.type === "merchant" || o.type === "shopper") &&
    o.status === "searching" &&
    !o.rider_id &&
    now - storeSearchLiveAt(o) > STORE_SEARCH_TIMEOUT_MS
  );
}

/** A store (checkout or single order) that never answered within the handover window. */
export function isStorePendingTimeout(o: Row, now = Date.now()): boolean {
  return (
    o.merchant_status === "pending" &&
    o.status === "processing" &&
    now - time(o.created_at) > BUNDLE_STORE_TIMEOUT_MS
  );
}
