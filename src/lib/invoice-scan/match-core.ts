// Matching what the invoice says against the store: supplier (NIF -> phone -> name) and, per line,
// product (supplier alias -> barcode -> store search -> Blink Library). The catalogue never goes to
// the AI. This file is the pure part (scoring / classification, unit-tested); match.ts does the I/O.
import { phoneKey } from "../phone-key";
import { fieldSimilarity } from "../pos-search";
import { normalizeSearch } from "../search-normalize";
import { rawKey } from "./reconcile";
import type { ReconciledHeader, ReconciledLine } from "./types";

// ─── Types (the payload shapes) ─────────────────────────────────────

export interface SupplierRow {
  id: string;
  name: string;
  phone: string | null;
  tax_id: string | null;
  balance: number;
}
export interface SupplierMatch {
  supplier_id: string;
  name: string;
  phone: string | null;
  balance: number;
  by: "tax_id" | "phone" | "name";
}
export interface CatalogProduct {
  id: string;
  title: string;
  brand: string | null;
  barcode: string | null;
  image: string | null;
  stock: number;
  cost_price: number | null;
  pos_price: number | null;
  sale_unit: string | null;
}
export interface ProductSummary {
  id: string;
  title: string;
  image_url: string | null;
  stock: number;
  cost_price: number | null;
  pos_price: number | null;
  sale_unit: string | null;
}
export interface LineMatch {
  status: "matched" | "check" | "new";
  by: "alias" | "barcode" | "search" | null;
  product: ProductSummary | null;
  candidates: { id: string; title: string; image_url: string | null; score: number }[];
  library: { id: string; title: string; image_url: string | null } | null;
}

// ─── Pure: supplier ─────────────────────────────────────────────────

const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "");
export const NAME_SUPPLIER_THRESHOLD = 0.8;

export function matchSupplier(
  header: Pick<ReconciledHeader, "supplier_name" | "supplier_tax_id" | "supplier_phone">,
  suppliers: SupplierRow[]
): SupplierMatch | null {
  const out = (s: SupplierRow, by: SupplierMatch["by"]): SupplierMatch => ({
    supplier_id: s.id,
    name: s.name,
    phone: s.phone,
    balance: Number(s.balance),
    by,
  });
  const nif = digits(header.supplier_tax_id);
  if (nif.length >= 6) {
    const s = suppliers.find((x) => digits(x.tax_id) === nif);
    if (s) return out(s, "tax_id");
  }
  const phone = digits(header.supplier_phone);
  if (phone.length >= 8) {
    const key = phoneKey(phone);
    const s = suppliers.find((x) => digits(x.phone).length >= 8 && phoneKey(x.phone ?? "") === key);
    if (s) return out(s, "phone");
  }
  const name = normalizeSearch(header.supplier_name);
  if (name.length >= 3) {
    let best: { s: SupplierRow; score: number } | null = null;
    for (const s of suppliers) {
      const n = normalizeSearch(s.name);
      const score = n === name ? 1 : fieldSimilarity(name, n);
      if (score >= NAME_SUPPLIER_THRESHOLD && (!best || score > best.score)) best = { s, score };
    }
    if (best) return out(best.s, "name");
  }
  return null;
}

// ─── Pure: products ─────────────────────────────────────────────────

/** The designation without pack hints ("PK×6", "CRT 12", "x24") so it compares to a catalogue title. */
export function cleanName(raw: string): string {
  return raw
    .replace(/(?:^|[\s(\[/-])(?:pk|pck|pcks|pack|packs|pqt|paquet|crt|crtn|ctn|carton|cartons|colis|bte|boite|boîte|box|علبة|كرتون|كارتون|باكيت|حزمة|رزمة|صندوق)\s*[x×*:/]?\s*\d{0,4}(?!\d)/giu, " ")
    .replace(/(?:^|[\s(\[/-])[x×*]\s*\d{1,4}(?![\d.,]*\s*(?:ml|cl|l|g|gr|kg|mg|cm|mm|m)\b)(?!\d)/giu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const MATCH_SCORE = 0.8;
export const MATCH_LEAD = 0.08;
export const CANDIDATE_MIN = 0.35;

export interface Scored {
  product: CatalogProduct;
  score: number;
}

const keyCache = new WeakMap<CatalogProduct, { title: string; full: string }>();
const keysOf = (p: CatalogProduct) => {
  let k = keyCache.get(p);
  if (!k) {
    k = { title: rawKey(p.title), full: p.brand ? rawKey(`${p.brand} ${p.title}`) : "" };
    keyCache.set(p, k);
  }
  return k;
};

/** Best-first products scoring >= CANDIDATE_MIN for this raw name (top `limit`). Punctuation is ignored ("Coca-Cola" = "coca cola"). */
export function scoreProducts(raw: string, products: CatalogProduct[], limit = 3): Scored[] {
  const q = rawKey(cleanName(raw) || raw);
  if (!q) return [];
  const out: Scored[] = [];
  for (const p of products) {
    const k = keysOf(p);
    let score = fieldSimilarity(q, k.title);
    if (k.full) score = Math.max(score, fieldSimilarity(q, k.full));
    if (score >= CANDIDATE_MIN) out.push({ product: p, score });
  }
  out.sort((a, b) => b.score - a.score || a.product.title.localeCompare(b.product.title));
  return out.slice(0, limit);
}

/** matched = a clear winner; check = candidates but unsure; new = nothing close. */
export function classify(scored: Scored[]): "matched" | "check" | "new" {
  if (!scored.length) return "new";
  const [top, second] = scored;
  if (top.score >= MATCH_SCORE && (!second || top.score - second.score >= MATCH_LEAD)) return "matched";
  return "check";
}

export const summarize = (p: CatalogProduct): ProductSummary => ({
  id: p.id,
  title: p.title,
  image_url: p.image || null,
  stock: Number(p.stock),
  cost_price: p.cost_price == null ? null : Number(p.cost_price),
  pos_price: p.pos_price == null ? null : Number(p.pos_price),
  sale_unit: p.sale_unit || null,
});

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Match one line against the in-memory lookups (no I/O). */
export function matchLine(
  line: Pick<ReconciledLine, "raw_name" | "barcode">,
  ctx: {
    catalog: CatalogProduct[];
    byId: ReadonlyMap<string, CatalogProduct>;
    aliases: ReadonlyMap<string, { product_id: string; pack_size: number }>;
    barcodes: ReadonlyMap<string, string>;
  }
): { match: LineMatch; alias_pack: number | null } {
  const empty = { candidates: [], library: null };
  const alias = ctx.aliases.get(rawKey(line.raw_name));
  const aliased = alias ? ctx.byId.get(alias.product_id) : undefined;
  if (alias && aliased) {
    return {
      match: { status: "matched", by: "alias", product: summarize(aliased), ...empty },
      alias_pack: alias.pack_size > 1 ? alias.pack_size : null,
    };
  }
  const code = line.barcode ? ctx.barcodes.get(line.barcode.trim()) : undefined;
  const coded = code ? ctx.byId.get(code) : undefined;
  if (coded) return { match: { status: "matched", by: "barcode", product: summarize(coded), ...empty }, alias_pack: null };

  const scored = scoreProducts(line.raw_name, ctx.catalog);
  const status = classify(scored);
  if (status === "matched") {
    return {
      match: {
        status,
        by: "search",
        product: summarize(scored[0].product),
        candidates: scored.map((s) => ({ id: s.product.id, title: s.product.title, image_url: s.product.image || null, score: r2(s.score) })),
        library: null,
      },
      alias_pack: null,
    };
  }
  return {
    match: {
      status,
      by: null,
      product: null,
      candidates: scored.map((s) => ({ id: s.product.id, title: s.product.title, image_url: s.product.image || null, score: r2(s.score) })),
      library: null,
    },
    alias_pack: null,
  };
}

