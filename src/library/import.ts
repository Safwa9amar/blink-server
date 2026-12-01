// Scraped products → Blink Library rows (library_products).
//
// - Only supermarket goods are kept: each product is filed under a library
//   category by `classifyProduct` (src/library/categories.ts) or skipped.
// - Never duplicates: a product is skipped when the library already has its
//   barcode (unique index), its source URL (`source_ref`), or the same
//   normalized name; duplicates inside the batch collapse the same way.
// - Photos are copied into the public `library` Storage bucket (no hotlinking
//   another shop's CDN); a product whose photo can't be fetched is kept as a
//   draft for staff to finish.
// - Every row records `source` / `source_ref`, so a whole import can be
//   reviewed or removed by source.
import { createHash } from "crypto";
import { foldSearchText } from "../lib/search-text";
import { supabaseAdmin } from "../lib/supabase";
import type { ScrapedProduct } from "../scrapers/types";
import { classifyProduct, isLibraryCategory, LIBRARY_CATEGORIES, normalizeText } from "./categories";

export type ImportStatus = "published" | "draft" | "auto";

export interface ImportOptions {
  /** "auto" (default): published when it has a photo, else draft. */
  status?: ImportStatus;
  dryRun?: boolean;
  /** Stop after this many new rows. */
  limit?: number;
  /** Parallel photo downloads. */
  concurrency?: number;
  log?: (msg: string) => void;
}

export interface ImportStats {
  scanned: number;
  notGrocery: number;
  /** Open Food Facts imports not shown to be sold in Algeria (see `algerianMarket`). */
  notAlgerian: number;
  lowQuality: number;
  duplicates: number;
  photoFailed: number;
  inserted: number;
  published: number;
  draft: number;
  byCategory: Record<string, number>;
  bySource: Record<string, number>;
}

const BUCKET = "library";
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const LEGACY_ICONS = new Set(["fire", "tag", "package", "gift", "trending", "grid", ""]);

// ─── text helpers ────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = {
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
  prime: "′",
  Prime: "″",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  laquo: "«",
  raquo: "»",
  times: "×",
  deg: "°",
};

/** Woo/HTML names arrive entity-encoded ("Pâtes &#8211; 500g"). */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n] ?? ENTITIES[n.toLowerCase()] ?? m);
}

/** Arabic script and no Latin letters. */
const arabicOnly = (s: string) => /[\u0600-\u06ff]/.test(s) && !/[a-z]/i.test(s);

/** Shops that append their own name to product names ("… – Pharmacie Djeddi"). */
const SHOP_SUFFIX = /\s*[–—-]\s*(para)?pharmacie djeddi\s*$/i;

const tidy = (s: string | undefined) => decodeEntities(s ?? "").replace(/\s+/g, " ").trim().replace(SHOP_SUFFIX, "");

/** The dedupe key for a name: accents/case/punctuation-insensitive. */
export const nameKey = (name: string) => normalizeText(tidy(name));

/** Brand without taxonomy prefixes ("xx:gullon" → "Gullon"), capped at 80 chars. */
export function cleanBrand(brand: string | undefined): string {
  const b = tidy(brand).replace(/^[a-z]{2}:/, "").replace(/-/g, " ").trim();
  return (b === b.toLowerCase() ? b.replace(/\b\p{L}/gu, (ch) => ch.toUpperCase()) : b).slice(0, 80);
}

/** Pack size printed in a name ("Huile Elio 5L" → "5 L"), else "". */
export function unitFromName(name: string): string {
  const m = tidy(name).match(/(\d+(?:[.,]\d+)?)\s*(kg|g|gr|grs|mg|l|ml|cl|litres?)\b/i);
  if (!m) return "";
  const u = m[2].toLowerCase().replace(/^grs?$/, "g").replace(/^litres?$/, "l");
  return `${m[1]} ${u === "l" ? "L" : u}`;
}

/** Junk names (codes, single words of digits, too short) aren't worth a library row. */
function usableName(name: string): boolean {
  const n = tidy(name);
  return n.length >= 3 && n.length <= 120 && /\p{L}{2,}/u.test(n) && !/^\d{4,}/.test(n) && !/^test\b/i.test(n);
}

// ─── categories ──────────────────────────────────────────────────────

/**
 * Make sure every library category exists. Existing rows keep any
 * translation an admin already entered; empty names and legacy (non
 * SF-Symbol) icons are filled in.
 */
export async function ensureLibraryCategories(dryRun = false) {
  const { data: rows, error } = await supabaseAdmin
    .from("library_categories")
    .select("id, name_en, name_fr, name_ar, icon");
  if (error) throw new Error(`library_categories: ${error.message}`);
  const byName = new Map((rows ?? []).map((r) => [String(r.name_en).toLowerCase(), r]));
  for (const def of LIBRARY_CATEGORIES) {
    const row = byName.get(def.nameEn.toLowerCase());
    if (dryRun) continue;
    if (!row) {
      const { error: e } = await supabaseAdmin.from("library_categories").insert({
        name_en: def.nameEn,
        name_fr: def.nameFr,
        name_ar: def.nameAr,
        slug: def.slug,
        icon: def.icon,
        status: "active",
        sort_order: def.sortOrder,
      });
      if (e) throw new Error(`category ${def.nameEn}: ${e.message}`);
      continue;
    }
    const patch: Record<string, string> = {};
    if (!row.name_fr) patch.name_fr = def.nameFr;
    if (!row.name_ar) patch.name_ar = def.nameAr;
    if (LEGACY_ICONS.has(row.icon ?? "")) patch.icon = def.icon;
    if (Object.keys(patch).length) {
      const { error: e } = await supabaseAdmin.from("library_categories").update(patch).eq("id", row.id);
      if (e) throw new Error(`category ${def.nameEn}: ${e.message}`);
    }
  }
}

// ─── photos ──────────────────────────────────────────────────────────

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

/** Download a photo (retrying 429/5xx/network errors — shops throttle bursts). */
async function downloadPhoto(url: string): Promise<{ bytes: Buffer; type: string } | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "BlinkLibraryImporter/1.0 (product catalog seeding)", Accept: "image/*" },
        signal: AbortSignal.timeout(25_000),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(String(res.status));
      if (!res.ok) return null;
      const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      return { bytes: Buffer.from(await res.arrayBuffer()), type };
    } catch {
      await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
    }
  }
  return null;
}

/** Copy one remote photo into the `library` bucket; its public URL, or null. */
async function rehostPhoto(url: string, source: string): Promise<string | null> {
  const got = await downloadPhoto(url);
  if (!got) return null;
  const ext = EXT[got.type];
  if (!ext || got.bytes.length < 500 || got.bytes.length > MAX_PHOTO_BYTES) return null;
  const path = `imports/${source}/${createHash("sha1").update(url).digest("hex").slice(0, 20)}.${ext}`;
  const { error } = await supabaseAdmin.storage
    .from(BUCKET)
    .upload(path, got.bytes, { contentType: got.type, upsert: true, cacheControl: "31536000" });
  if (error) return null;
  return supabaseAdmin.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

// ─── import ──────────────────────────────────────────────────────────

interface Candidate {
  p: ScrapedProduct;
  category: string;
  nameFr: string;
  nameEn: string;
  nameAr: string;
  barcode: string;
  key: string;
}

/** Sources that are Algerian shops: what they sell is on the Algerian market by definition. */
const ALGERIAN_SHOPS = new Set(["topribejaia", "efrilii", "ecomarket", "blink-fresh", "merchant"]);

/** Foreign supermarket own-labels and generic words that must not count as "sold here". */
const FOREIGN_BRANDS =
  /^(aldi|lidl|carrefour|auchan|bio village|leader price|top budget|eco ?\+|marque repere|aroma truffle|blanchaud|maitre prunille|soleil reunion|ocean.s essentials|alesto|rowan hill|nature|basmati|golden|mega|casa verdi|zero sauce|gold go|pro fruit|eden fruits|\d+)$/;

/**
 * Is an Open Food Facts product on the Algerian market? Algerian-made (GS1
 * prefix 613) always; an import only when its brand is also sold by one of
 * the Algerian shops we import from (OFF's "sold in Algeria" tag is
 * crowd-sourced and catches European store brands).
 */
export function algerianMarket(barcode: string, brand: string | undefined, shopText: string): boolean {
  if (barcode.startsWith("613")) return true;
  const b = normalizeText(cleanBrand(brand));
  if (!b || FOREIGN_BRANDS.test(b)) return false;
  const first = b.split(" ")[0];
  return first.length >= 3 && shopText.includes(` ${first}`);
}

async function loadExisting() {
  const barcodes = new Set<string>();
  const refs = new Set<string>();
  const keys = new Set<string>();
  const shopParts: string[] = [];
  const byCategory: Record<string, string[]> = {};
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from("library_products")
      .select("barcode, source_ref, name_en, name_fr, name_ar, brand, source, category")
      .range(from, from + 999);
    if (error) throw new Error(`library_products: ${error.message}`);
    for (const r of data ?? []) {
      if (r.barcode) barcodes.add(r.barcode);
      if (r.source_ref) refs.add(r.source_ref);
      if (ALGERIAN_SHOPS.has(r.source)) shopParts.push(normalizeText(`${r.name_fr} ${r.name_en} ${r.brand}`));
      (byCategory[r.category] ??= []).push(` ${foldSearchText(`${r.name_fr} ${r.name_en} ${r.name_ar}`)} `);
      for (const n of [r.name_fr, r.name_en, r.name_ar]) {
        const k = n ? nameKey(n) : "";
        if (k) keys.add(k);
      }
    }
    if (!data || data.length < 1000) break;
  }
  return { barcodes, refs, keys, byCategory, shopText: ` ${shopParts.join(" ")} ` };
}

export async function importToLibrary(products: ScrapedProduct[], opts: ImportOptions = {}): Promise<ImportStats> {
  const { status = "auto", dryRun = false, limit = Infinity, concurrency = 4, log = console.log } = opts;
  const stats: ImportStats = {
    scanned: products.length,
    notGrocery: 0,
    notAlgerian: 0,
    lowQuality: 0,
    duplicates: 0,
    photoFailed: 0,
    inserted: 0,
    published: 0,
    draft: 0,
    byCategory: {},
    bySource: {},
  };

  await ensureLibraryCategories(dryRun);
  const existing = await loadExisting();

  // Most popular first, so a `limit` keeps the products shoppers actually buy.
  const ordered = [...products].sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0));
  const picked: Candidate[] = [];
  for (const p of ordered) {
    if (picked.length >= limit) break;
    // A name written only in Arabic script belongs in name_ar, not fr/en
    // (both UIs fall back across languages).
    const raw = { fr: tidy(p.nameFr || p.name), en: tidy(p.nameEn), ar: tidy(p.nameAr) };
    const nameAr = raw.ar || [raw.fr, raw.en].find(arabicOnly) || "";
    const nameFr = arabicOnly(raw.fr) ? "" : raw.fr;
    const nameEn = (arabicOnly(raw.en) ? "" : raw.en) || nameFr;
    const display = nameFr || nameEn || nameAr;
    // Scraped rows need a photo; curated ones (pre-filed) without one become drafts.
    if (!usableName(display) || (!(p.imageUrl || p.images?.length) && !isLibraryCategory(p.category))) {
      stats.lowQuality++;
      continue;
    }
    const category = isLibraryCategory(p.category)
      ? p.category
      : classifyProduct(`${nameFr} ${nameEn} ${nameAr}`, [...(p.tags ?? []), p.category, p.subcategory ?? ""]);
    if (!category) {
      stats.notGrocery++;
      continue;
    }
    // Curated staple already carried (any brand) in its category: don't add it.
    if (p.existsIf?.length) {
      const words = p.existsIf.map((w) => foldSearchText(w));
      const names = existing.byCategory[category] ?? [];
      if (names.some((n) => words.some((w) => n.includes(w)))) {
        stats.duplicates++;
        continue;
      }
    }
    const barcode = String(p.barcode ?? p.ean ?? "").trim();
    if (p.source === "openfoodfacts" && !algerianMarket(barcode, p.brand, existing.shopText)) {
      stats.notAlgerian++;
      continue;
    }
    const key = nameKey(display);
    const keys = [key, nameKey(nameEn)].filter(Boolean);
    if (
      (barcode && existing.barcodes.has(barcode)) ||
      existing.refs.has(p.sourceUrl) ||
      keys.some((k) => existing.keys.has(k))
    ) {
      stats.duplicates++;
      continue;
    }
    if (barcode) existing.barcodes.add(barcode);
    existing.refs.add(p.sourceUrl);
    for (const k of keys) existing.keys.add(k);
    picked.push({ p, category, nameFr, nameEn, nameAr, barcode, key });
  }

  log(
    `[library-import] ${picked.length} new products to add (${stats.duplicates} duplicates, ${stats.notGrocery} not grocery, ${stats.notAlgerian} not on the Algerian market, ${stats.lowQuality} low quality)`
  );
  if (dryRun) {
    for (const c of picked) {
      stats.byCategory[c.category] = (stats.byCategory[c.category] ?? 0) + 1;
      stats.bySource[c.p.source] = (stats.bySource[c.p.source] ?? 0) + 1;
    }
    stats.inserted = picked.length;
    return stats;
  }

  const rows = await mapLimit(picked, concurrency, async (c) => {
    const urls = [c.p.imageUrl, ...(c.p.images ?? [])].filter((u, i, a): u is string => !!u && a.indexOf(u) === i).slice(0, 1);
    const photos = (await Promise.all(urls.map((u) => rehostPhoto(u, c.p.source)))).filter((u): u is string => !!u);
    if (!photos.length) stats.photoFailed++;
    // A one-word name with no brand ("Fromage") isn't identifiable enough to go live unreviewed.
    // (Curated lists that pre-file their products — loose fresh goods like "Tomate" — are exempt.)
    const vague =
      !isLibraryCategory(c.p.category) && !cleanBrand(c.p.brand) && (c.nameFr || c.nameEn || c.nameAr).split(/\s+/).length < 2;
    const rowStatus = status === "auto" ? (photos.length && !vague ? "published" : "draft") : status;
    return {
      name_en: c.nameEn,
      name_fr: c.nameFr,
      name_ar: c.nameAr,
      description_en: "",
      description_fr: tidy(c.p.description).slice(0, 500),
      description_ar: "",
      barcode: c.barcode,
      brand: cleanBrand(c.p.brand),
      category: c.category,
      unit: tidy(c.p.quantity) || unitFromName(c.nameFr),
      photos,
      status: rowStatus,
      source: c.p.source,
      source_ref: c.p.sourceUrl,
    };
  });

  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const { error } = await supabaseAdmin.from("library_products").insert(chunk);
    const done = error ? await insertOneByOne(chunk) : chunk;
    for (const r of done) {
      stats.inserted++;
      if (r.status === "published") stats.published++;
      else stats.draft++;
      stats.byCategory[r.category] = (stats.byCategory[r.category] ?? 0) + 1;
      stats.bySource[r.source] = (stats.bySource[r.source] ?? 0) + 1;
    }
    log(`[library-import] ${Math.min(i + 100, rows.length)}/${rows.length}`);
  }
  return stats;
}

/** A chunk failed (e.g. a barcode raced in): keep every row that still fits. */
async function insertOneByOne<T extends Record<string, unknown>>(chunk: T[]): Promise<T[]> {
  const ok: T[] = [];
  for (const row of chunk) {
    const { error } = await supabaseAdmin.from("library_products").insert(row);
    if (!error) ok.push(row);
  }
  return ok;
}
