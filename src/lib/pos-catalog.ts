// Blink POS catalog rules (pure, tested in pos-catalog.test.ts). The POS catalog
// IS the store's `store_products`: the till reads/writes the POS-only columns
// directly (pos_price, cost_price, stock, min_stock, sale_unit, dates, barcodes,
// category) while the online `price` keeps going through the merchant review
// flow (lib/product-review.ts).

import { marginPct } from "./pos-inventory";

export const SALE_UNITS = ["each", "kg", "g", "l", "ml", "m", "box", "pack"] as const;
export type SaleUnit = (typeof SALE_UNITS)[number];

/** Accepts the POS's old upper-case units (EACH, KG, …) and any case. Unknown -> null. */
export function normalizeSaleUnit(input: unknown): SaleUnit | null {
  const u = String(input ?? "").trim().toLowerCase();
  return (SALE_UNITS as readonly string[]).includes(u) ? (u as SaleUnit) : null;
}

/** The price the till charges: the in-store price, else the online one. */
export const tillPrice = (posPrice: number | string | null | undefined, price: number | string | null | undefined) =>
  Number(posPrice ?? price ?? 0);

/** Trim, drop empties and duplicates (first wins), keeping order. */
export function normalizeBarcodes(codes: readonly string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of codes ?? []) {
    const c = String(raw ?? "").trim();
    if (c && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

/** Primary code first, then the other POS codes, no duplicates. */
export function productBarcodes(primary: string | null | undefined, extra: readonly string[] | null | undefined): string[] {
  return normalizeBarcodes([primary ?? "", ...(extra ?? [])]);
}

/** A pos_barcodes row as the product queries join it. */
export interface BarcodeRow {
  code: string;
  created_at?: string;
  /** true = printed on the carton. Absent (old rows / selects) = a unit code. */
  is_pack?: boolean | null;
}

/**
 * The codes of a product split by kind: `barcodes` = unit codes (the primary first, then the others in
 * creation order), `pack_barcodes` = carton codes. A code is never in both.
 */
export function splitProductBarcodes(primary: string | null | undefined, rows: readonly BarcodeRow[] | null | undefined): { barcodes: string[]; pack_barcodes: string[] } {
  const sorted = [...(rows ?? [])].sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")));
  const pack_barcodes = normalizeBarcodes(sorted.filter((b) => b.is_pack).map((b) => b.code));
  const packSet = new Set(pack_barcodes);
  const barcodes = productBarcodes(primary, sorted.filter((b) => !b.is_pack).map((b) => b.code)).filter((c) => !packSet.has(c));
  return { barcodes, pack_barcodes };
}

export type StockLevel = "out" | "low" | "ok";

/** minStock 0 = no alert level set: only "out". A product AT minStock counts as low. */
export function stockLevel(stock: number, minStock: number): StockLevel {
  if (stock <= 0) return "out";
  if (minStock > 0 && stock <= minStock) return "low";
  return "ok";
}

export const isLowStock = (stock: number, minStock: number) => stockLevel(stock, minStock) === "low";

/** `YYYY-MM-DD` or null (Postgres `date` columns come back in that form already). */
export function dateOnly(v: unknown): string | null {
  if (!v) return null;
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/** Whole days from `now` (UTC calendar) to the expiry date; negative when past. */
export function daysUntil(expiry: string, now = new Date()): number {
  const a = Date.parse(`${expiry}T00:00:00Z`);
  const b = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
  return Math.round((a - b) / 86_400_000);
}

export interface PosProductRow {
  id: string;
  title: string;
  description?: string | null;
  image?: string | null;
  photos?: string[] | null;
  brand?: string | null;
  category?: string | null;
  barcode?: string | null;
  price: number | string;
  pos_price: number | string | null;
  cost_price: number | string | null;
  stock: number | string;
  min_stock: number | string | null;
  sale_unit: string | null;
  production_date?: string | null;
  expiry_date?: string | null;
  is_available?: boolean | null;
  review_status?: string | null;
  review_note?: string | null;
  suggested_price?: number | string | null;
  blink_price?: number | string | null;
  suggestion_status?: string | null;
  library_product_id?: string | null;
  created_at: string;
  updated_at: string;
  pack_qty?: number | string | null;
  pack_price?: number | string | null;
  price_2?: number | string | null;
  price_3?: number | string | null;
  barcodes?: BarcodeRow[] | null;
}

const n = (v: unknown) => Number(v ?? 0);
const nn = (v: unknown) => (v == null ? null : Number(v));

/** The API's product: till price in `price`, the online one in `online_price`. */
export interface PosProductCosts {
  avg_cost: number | null;
  unknown_qty: number;
  next_expiry: string | null;
}

export function toPosProduct(row: PosProductRow, opts: { showCost: boolean; costs?: PosProductCosts | null }) {
  const photos = row.photos ?? [];
  const costs = opts.costs ?? null;
  const lastCost = Number(row.cost_price ?? 0) > 0 ? Number(row.cost_price) : null;
  const avgCost = costs?.avg_cost ?? null;
  const codes = splitProductBarcodes(row.barcode, row.barcodes);
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? null,
    image: photos[0] ?? row.image ?? "",
    photos,
    brand: row.brand ?? "",
    category: row.category ?? "",
    barcodes: codes.barcodes,
    pack_barcodes: codes.pack_barcodes,
    price: tillPrice(row.pos_price, row.price),
    pos_price: nn(row.pos_price),
    pack_qty: nn(row.pack_qty),
    pack_price: nn(row.pack_price),
    price_2: nn(row.price_2),
    price_3: nn(row.price_3),
    online_price: n(row.price),
    cost_price: opts.showCost ? nn(row.cost_price) : null,
    stock: n(row.stock),
    min_stock: n(row.min_stock),
    sale_unit: normalizeSaleUnit(row.sale_unit) ?? "each",
    production_date: dateOnly(row.production_date),
    expiry_date: dateOnly(row.expiry_date),
    is_available: row.is_available ?? true,
    review_status: (row.review_status ?? "approved") as "approved" | "pending" | "rejected",
    review_note: row.review_note ?? null,
    suggested_price: nn(row.suggested_price),
    blink_price: nn(row.blink_price),
    suggestion_status: (row.suggestion_status ?? null) as "pending" | "accepted" | "declined" | null,
    library_product_id: row.library_product_id ?? null,
    // Inventory A: buy prices and margins are owner / manager only.
    avg_cost: opts.showCost ? avgCost : null,
    last_cost: opts.showCost ? lastCost : null,
    margin_pct: opts.showCost ? marginPct(tillPrice(row.pos_price, row.price), avgCost ?? lastCost) : null,
    owed: Math.max(0, -n(row.stock)),
    unknown_cost_qty: costs?.unknown_qty ?? 0,
    next_expiry: costs?.next_expiry ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Escape `%`, `,`, `(`, `)` so a search term is safe inside a PostgREST `or()` filter. */
export const searchTerm = (q: string) => q.replace(/[%,()*\\]/g, " ").replace(/\s+/g, " ").trim();
