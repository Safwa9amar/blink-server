// Till sale rules, kept pure and unit-tested (pos-sales.test.ts). Port of
// safwanPos `src/lib/cart-math.ts` + the arithmetic of `completeSale`
// (src/app/pos/actions.ts). The authoritative sale is made inside the SQL
// function `pos_complete_sale` (supabase/migrations/20261129121020_pos_sales.sql);
// this module mirrors its money rules for display values (change) and input checks.

import type { CustomerPack } from "./pack-pricing";

export type PosPaymentType = "cash" | "card" | "credit";

/** 2-decimal money rounding (epsilon-nudged so 1.005 rounds the way a receipt reader expects). */
export function roundMoney(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

export const roundQty = (q: number) => Math.round((q + Number.EPSILON) * 1000) / 1000;

export function sumMoney(amounts: number[]): number {
  return roundMoney(amounts.reduce((t, a) => t + a, 0));
}

/** Coerce untrusted input to a non-negative money amount; `fallback` for NaN/Infinity/negatives. */
export function toMoney(value: unknown, fallback = 0): number {
  const parsed = typeof value === "string" ? Number.parseFloat(value) : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return roundMoney(parsed);
}

export interface SaleLineInput {
  price: number;
  quantity: number;
}

/** Each line is rounded before summing so weighted goods (0.35 kg at 249.99) leave no residue. */
export function calculateTotals(lines: SaleLineInput[]) {
  const subtotal = roundMoney(lines.reduce((s, l) => s + roundMoney(l.price * l.quantity), 0));
  return { subtotal, totalItems: lines.reduce((s, l) => s + l.quantity, 0), totalAmount: subtotal };
}

/** A discount is clamped into [0, total] so it can never invert the sale. */
export function clampDiscount(discount: unknown, totalAmount: number): number {
  return Math.min(toMoney(discount, 0), roundMoney(totalAmount));
}

/**
 * How much of a sale was paid, the change to hand back and the debt left.
 * - credit: defaults to paying NOTHING (a blank deposit is not "paid in full"),
 *   capped at the sale value; the rest is debt on the customer's balance.
 * - cash/card: settled in full; the banknote tendered is NOT stored — the excess
 *   is change (display only), so takings are never overstated.
 */
export function resolveAmountPaid(paymentType: PosPaymentType, entered: unknown, finalAmount: number) {
  const total = roundMoney(finalAmount);
  if (paymentType === "credit") {
    const deposit = Math.min(toMoney(entered, 0), total);
    return { amountPaid: deposit, change: 0, debt: roundMoney(total - deposit) };
  }
  const tendered = toMoney(entered, total);
  return { amountPaid: total, change: Math.max(0, roundMoney(tendered - total)), debt: 0 };
}

/** Full sale arithmetic from priced lines (same order of operations as pos_complete_sale). */
export function resolveSale(lines: SaleLineInput[], paymentType: PosPaymentType, discount: unknown, entered: unknown) {
  const { totalAmount } = calculateTotals(lines);
  const appliedDiscount = Math.min(roundMoney(toMoney(discount, 0)), totalAmount);
  const finalAmount = roundMoney(totalAmount - appliedDiscount);
  return { totalAmount, discount: appliedDiscount, finalAmount, ...resolveAmountPaid(paymentType, entered, finalAmount) };
}

/** Would a credit sale's debt break the customer's ceiling? NULL limit = no ceiling, 0 = no credit at all. */
export function exceedsCreditLimit(balance: number, limit: number | null, debt: number): boolean {
  if (limit === null || debt <= 0) return false;
  return roundMoney(roundMoney(balance) + debt) > roundMoney(limit);
}

/** Merge duplicate cart lines so the stock guard sees the true demand per product. */
export function mergeLines<T extends { product_id: string; quantity: number }>(items: T[]): { product_id: string; quantity: number }[] {
  const by = new Map<string, number>();
  for (const i of items) by.set(i.product_id, roundQty((by.get(i.product_id) ?? 0) + i.quantity));
  return [...by].map(([product_id, quantity]) => ({ product_id, quantity }));
}

/** The priced-pack shape pos_complete_sale takes in `p_packs` (price + contents incl. free units). */
export function toSqlPacks(packs: readonly CustomerPack[]) {
  return packs.map((p) => ({
    pack_id: p.id,
    name: p.name,
    price: p.price,
    items: p.items.map((i) => ({ product_id: i.product_id, name: i.name, quantity: i.quantity, free_qty: i.free_qty })),
  }));
}

/**
 * How many whole packs the stock can cover: the tightest content product,
 * floor(stock / (quantity + free units)). `reserved` = units of a product
 * already claimed (e.g. loose lines in the same cart).
 */
export function maxSellablePacks(
  items: readonly { product_id: string; quantity: number; free_qty: number }[],
  stock: ReadonlyMap<string, number>,
  reserved: ReadonlyMap<string, number> = new Map()
): number {
  let max = Infinity;
  for (const i of items) {
    const per = i.quantity + i.free_qty;
    if (!(per > 0)) continue;
    const free = (stock.get(i.product_id) ?? 0) - (reserved.get(i.product_id) ?? 0);
    max = Math.min(max, Math.max(0, Math.floor((free + 1e-9) / per)));
  }
  return Number.isFinite(max) ? max : 0;
}

/** `YYYY-MM-DD` -> UTC midnight, or null when it is not a real calendar date. */
export function parseDueDateInput(input: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? d : null;
}

export type DueDateResult = { ok: true; date: Date } | { ok: false; error: string };

/** A due date must be a real day and not in the past (compared as UTC calendar days). */
export function validateDueDate(input: string, now = new Date()): DueDateResult {
  const date = parseDueDateInput(input);
  if (!date) return { ok: false, error: "The due date is not a valid date." };
  const today = parseDueDateInput(now.toISOString().slice(0, 10))!;
  if (date < today) return { ok: false, error: "The due date cannot be in the past." };
  return { ok: true, date };
}

/** `POS|<code>|<message>` as raised by the SQL functions -> { code, message }. */
export function parsePosDbError(message: string | undefined | null): { code: string; message: string } | null {
  const m = /POS\|([a-z_]+)\|([\s\S]*)/.exec(message ?? "");
  return m ? { code: m[1], message: m[2].trim() } : null;
}
