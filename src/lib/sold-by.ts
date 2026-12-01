// How a product is sold, and which quantities that allows. Pure, so it's
// unit-testable (see sold-by.test.ts). POST /orders checks every line here.
//
// - 'unit': by the piece — whole numbers only.
// - 'weight': by weight in kg — decimals (1.5 kg), at least MIN_WEIGHT_QTY.

export const SOLD_BY = ["unit", "weight"] as const;
export type SoldBy = (typeof SOLD_BY)[number];

/** Smallest weight a customer can order (kg). */
export const MIN_WEIGHT_QTY = 0.05;
/** Quantities carry at most this many decimals (stock is numeric(12,3)). */
export const QTY_DECIMALS = 3;

/** True when `qty` has at most `decimals` decimals (tolerant of float noise). */
export function hasAtMostDecimals(qty: number, decimals = QTY_DECIMALS): boolean {
  const f = 10 ** decimals;
  return Number.isFinite(qty) && Math.abs(Math.round(qty * f) - qty * f) < 1e-6;
}

/** Why a product line's quantity is refused for the way it's sold, or null. */
export function validateLineQuantity(soldBy: SoldBy | string | null | undefined, qty: number): string | null {
  if (!(qty > 0) || !hasAtMostDecimals(qty)) return `quantity must be positive with at most ${QTY_DECIMALS} decimals`;
  if (soldBy === "weight") {
    return qty >= MIN_WEIGHT_QTY ? null : `quantity must be at least ${MIN_WEIGHT_QTY} kg`;
  }
  return Number.isInteger(qty) ? null : "this product is sold by the piece: quantity must be a whole number";
}

/** A line total in money: unit price × quantity, rounded to cents (no float drift from decimal kg). */
export const lineTotal = (unitPrice: number, qty: number): number => Math.round(unitPrice * qty * 100) / 100;
