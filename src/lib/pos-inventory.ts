// Blink POS inventory — pure rules (no I/O). Stock itself only changes in SQL
// (trigger pos_stock_track, migration 20261205170000).
export const ADJUST_IN_REASONS = ["found", "customer_return", "opening", "correction"] as const;
export const ADJUST_OUT_REASONS = ["damaged", "lost", "expired", "theft", "own_use", "correction"] as const;
export type AdjustInReason = (typeof ADJUST_IN_REASONS)[number];
export type AdjustOutReason = (typeof ADJUST_OUT_REASONS)[number];

const WEIGHED = new Set(["kg", "g", "l", "ml", "m"]);
export const isWeighedUnit = (u: string | null | undefined) => !!u && WEIGHED.has(u);

/** Margin % = (price − cost) / price. Null when the cost is unknown or the price is 0. */
export function marginPct(price: number, cost: number | null | undefined): number | null {
  if (cost == null || !(price > 0)) return null;
  return Math.round(((price - cost) / price) * 1000) / 10;
}
