// Pure rules for the "new purchase order" screen: scan intent, product ranking, last-cost
// picking, usual products and the receive-now payment. I/O lives in routes/pos/suppliers/purchase.ts.
import { normalizeSearch } from "./search-normalize";
import { rankHit, sortByRank } from "./pos-search";
import { round2 } from "./pos-purchases";

export const SCAN_MIN_DIGITS = 6;
export const SCAN_MAX_DIGITS = 14;

/** Digits of a typed/scanned code (Arabic-Indic and Persian digits folded), or null when it is not 6-14 digits. */
export function scanCode(input: string | null | undefined): string | null {
  const t = normalizeSearch(input).replace(/\s+/g, "");
  return new RegExp(`^\\d{${SCAN_MIN_DIGITS},${SCAN_MAX_DIGITS}}$`).test(t) ? t : null;
}

export type PurchaseSource = "all" | "mine" | "library" | "low";

export interface PurchaseProductRow {
  id: string;
  title: string;
  brand?: string | null;
  barcode: string | null;
  image: string | null;
  photos?: string[] | null;
  stock: number | string;
  min_stock: number | string | null;
  sale_unit: string;
  cost_price: number | string | null;
  price?: number | string | null;
  pos_price: number | string | null;
}

export interface PurchaseProduct {
  id: string;
  title: string;
  image_url: string | null;
  barcode: string;
  stock: number;
  min_stock: number | null;
  sale_unit: string;
  cost_price: number | null;
  pos_price: number | null;
  last_cost_from_supplier: number | null;
  last_bought_at: string | null;
}

export interface LastCost {
  cost: number;
  at: string;
}

export interface CostRow {
  product_id: string | null;
  cost_price: number | string;
  bought_at: string;
}

/** First (newest) cost per product; rows may come in any order. */
export function pickLastCosts(rows: readonly CostRow[]): Map<string, LastCost> {
  const out = new Map<string, LastCost>();
  for (const r of rows) {
    if (!r.product_id) continue;
    const prev = out.get(r.product_id);
    if (!prev || r.bought_at > prev.at) out.set(r.product_id, { cost: Number(r.cost_price), at: r.bought_at });
  }
  return out;
}

const num = (v: number | string | null | undefined): number | null => (v == null || v === "" ? null : Number(v));

export function toPurchaseProduct(r: PurchaseProductRow, last?: LastCost | null): PurchaseProduct {
  const min = num(r.min_stock);
  return {
    id: r.id,
    title: r.title,
    image_url: r.photos?.[0] || r.image || null,
    barcode: r.barcode ?? "",
    stock: Number(r.stock) || 0,
    min_stock: min,
    sale_unit: r.sale_unit,
    cost_price: num(r.cost_price),
    pos_price: num(r.pos_price) ?? num(r.price),
    last_cost_from_supplier: last ? last.cost : null,
    last_bought_at: last ? last.at : null,
  };
}

/** Below its reorder level. */
export const isLow = (p: { stock: number; min_stock: number | null }) => p.min_stock != null && p.stock < p.min_stock;

/** Most short first (min - stock), then title. */
export function sortLow<T extends { stock: number; min_stock: number | null; title: string }>(items: T[]): T[] {
  const gap = (p: T) => (p.min_stock ?? 0) - p.stock;
  return items.filter(isLow).sort((a, b) => gap(b) - gap(a) || a.title.localeCompare(b.title));
}

/** Rank store products for a query (exact > starts > word > contains), stable. */
export function rankProducts<T extends { title: string; barcode: string }>(q: string, items: T[], extra: (t: T) => (string | null | undefined)[] = () => []): T[] {
  const matched = items.filter((p) => rankHit(q, [p.title, p.barcode, ...extra(p)]) > 0);
  return sortByRank(matched, (p) => rankHit(q, [p.title, p.barcode, ...extra(p)]), (p) => p.title);
}

export interface UsualRow {
  product_id: string | null;
  quantity: number | string;
  bought_at: string;
}

/** Products on a supplier's orders: most frequent first, then most recent. `last_qty` = quantity on the newest line. */
export function aggregateUsual(rows: readonly UsualRow[]): { product_id: string; times: number; last_qty: number; last_at: string }[] {
  const m = new Map<string, { times: number; last_qty: number; last_at: string }>();
  for (const r of rows) {
    if (!r.product_id) continue;
    const e = m.get(r.product_id);
    if (!e) m.set(r.product_id, { times: 1, last_qty: Number(r.quantity), last_at: r.bought_at });
    else {
      e.times += 1;
      if (r.bought_at > e.last_at) {
        e.last_at = r.bought_at;
        e.last_qty = Number(r.quantity);
      }
    }
  }
  return [...m]
    .map(([product_id, e]) => ({ product_id, ...e }))
    .sort((a, b) => b.times - a.times || (a.last_at < b.last_at ? 1 : a.last_at > b.last_at ? -1 : 0));
}

export type PaymentInput = { mode: "full" | "partial" | "credit"; amount?: number | null };

/** Error code (a `code:*` the SQL also raises) or null when the payment is fine for an order of `total`. */
export function paymentProblem(p: PaymentInput | null | undefined, total: number): "invalid_amount" | null {
  if (!p || p.mode !== "partial") return null;
  const a = round2(Number(p.amount ?? 0));
  return a > 0 && a <= round2(total) ? null : "invalid_amount";
}

/** What the SQL function receives: amount only for a partial payment. */
export function paymentArg(p: PaymentInput | null | undefined): { mode: "full" | "partial" | "credit"; amount?: number } {
  const mode = p?.mode ?? "credit";
  return mode === "partial" ? { mode, amount: round2(Number(p?.amount ?? 0)) } : { mode };
}
