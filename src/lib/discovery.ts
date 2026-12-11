/**
 * Customer discovery rankings — pure rules (no I/O; node-tested in
 * discovery.test.ts). The counts come from the SQL functions in
 * 20261221130000_discovery_rankings.sql.
 */

/** Days of orders that make a store "trending". */
export const TRENDING_WINDOW_DAYS = 7;

export type Popularity = { issued: number; used: number };

/**
 * Home "Top deals": promos and deals together, the most used first. Used
 * (coupons that paid for an order) beats issued (coupons taken); staff's
 * `sort_order` (their pick of the best) breaks ties and orders the unused.
 */
export function rankTopDeals<P extends { id: string; sort_order: number }>(
  promotions: readonly P[],
  popularity: ReadonlyMap<string, Popularity>,
): P[] {
  const of = (p: P) => popularity.get(p.id) ?? { issued: 0, used: 0 };
  return [...promotions].sort((a, b) => {
    const pa = of(a);
    const pb = of(b);
    return pb.used - pa.used || pb.issued - pa.issued || a.sort_order - b.sort_order;
  });
}

/**
 * Marketplace "Trending stores": stores with orders in the window, the
 * busiest first; rating breaks ties. A store with no order isn't trending.
 */
export function rankTrendingStores<S extends { id: string; rating: number }>(
  stores: readonly S[],
  orders: ReadonlyMap<string, number>,
): S[] {
  const of = (s: S) => orders.get(s.id) ?? 0;
  return stores
    .filter((s) => of(s) > 0)
    .sort((a, b) => of(b) - of(a) || b.rating - a.rating);
}

/**
 * Marketplace "Best rated": rated stores only (a 0.0 with no review is not a
 * rating), the highest first; more reviews breaks ties.
 */
export function rankBestRated<S extends { rating: number; review_count: number }>(
  stores: readonly S[],
): S[] {
  return stores
    .filter((s) => s.review_count > 0 && s.rating > 0)
    .sort((a, b) => b.rating - a.rating || b.review_count - a.review_count);
}
