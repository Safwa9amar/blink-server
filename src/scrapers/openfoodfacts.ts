// Open Food Facts — the open, crowd-sourced product database (ODbL data,
// CC BY-SA images). Its Algeria slice (dz.openfoodfacts.org) carries real
// EAN barcodes (Algerian GS1 prefix 613 plus imported goods sold here), brands,
// French/Arabic/English names, pack sizes and front-of-pack photos — the
// barcode backbone of the Blink Library. Pages come from Search-a-licious
// (search.openfoodfacts.org, Elasticsearch-backed); the legacy
// /cgi/search.pl endpoint is rate-limited (~10 req/min) and often 503s.
// Pages are still fetched slowly and retried on 429/5xx.
import type { ScraperResult, ScrapedProduct } from "./types.js";
import { cleanText, makeProduct, sleep } from "./utils.js";

const BASE = "https://search.openfoodfacts.org";
const PAGE_SIZE = 100;
const PAGE_DELAY_MS = 3_000;
const USER_AGENT = "BlinkLibraryImporter/1.0 (product catalog seeding)";

const FIELDS = [
  "code",
  "product_name",
  "product_name_fr",
  "product_name_ar",
  "product_name_en",
  "generic_name_fr",
  "brands",
  "quantity",
  "categories",
  "categories_tags",
  "image_front_url",
  "unique_scans_n",
  "countries_tags",
].join(",");

/** EAN-8 / UPC-A / EAN-13 only — internal store codes are not barcodes. */
const isBarcode = (code: string) => /^\d{8}$|^\d{12,13}$/.test(code);

async function fetchPage(page: number): Promise<any[] | null> {
  const q = encodeURIComponent('countries:"en:algeria"');
  const url = `${BASE}/search?q=${q}&page_size=${PAGE_SIZE}&page=${page}&sort_by=-unique_scans_n&fields=${FIELDS}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(90_000),
      });
      if (res.ok) {
        const data = await res.json();
        return Array.isArray(data?.hits) ? data.hits : null;
      }
      if (res.status !== 429 && res.status < 500) return null;
    } catch {
      // network hiccup / timeout — back off and retry
    }
    await sleep(15_000 * (attempt + 1));
  }
  return null;
}

/**
 * The most specific category tags. OFF lists them generic → specific
 * ("plant-based-foods-and-beverages" … "potato-crisps"); the generic head
 * would file crisps under Drinks. Search-a-licious names the field
 * `categories`, the legacy API `categories_tags`.
 */
function specificCategories(p: any): string[] {
  const tags = Array.isArray(p.categories) ? p.categories : Array.isArray(p.categories_tags) ? p.categories_tags : [];
  return tags.filter((t: unknown): t is string => typeof t === "string").slice(-3);
}

/** First brand, without the taxonomy prefix ("xx:gullon" → "Gullon"). */
function firstBrand(brands: unknown): string | undefined {
  const first = Array.isArray(brands) ? brands[0] : String(brands ?? "").split(",")[0];
  const name = cleanText(String(first ?? "").replace(/^[a-z]{2}:/, "").replace(/-/g, " "));
  if (!name) return undefined;
  return name === name.toLowerCase() ? name.replace(/\b\p{L}/gu, (c) => c.toUpperCase()) : name;
}

function mapProduct(p: any): ScrapedProduct | null {
  const code = String(p.code ?? "").trim();
  const fr = cleanText(p.product_name_fr ?? "");
  const ar = cleanText(p.product_name_ar ?? "");
  const en = cleanText(p.product_name_en ?? "");
  const any = cleanText(p.product_name ?? "");
  const name = fr || en || any || ar;
  if (!isBarcode(code) || !name || !p.image_front_url) return null;
  return makeProduct({
    source: "openfoodfacts",
    sourceUrl: `https://world.openfoodfacts.org/product/${code}`,
    name,
    nameFr: fr || any || undefined,
    nameAr: ar || undefined,
    nameEn: en || undefined,
    tags: specificCategories(p),
    category: specificCategories(p).at(-1) ?? "uncategorized",
    description: cleanText(p.generic_name_fr ?? "") || undefined,
    imageUrl: p.image_front_url,
    images: [p.image_front_url],
    brand: firstBrand(p.brands),
    barcode: code,
    ean: code,
    quantity: cleanText(String(p.quantity ?? "")) || undefined,
    popularity: Number(p.unique_scans_n) || 0,
  });
}

export async function scrapeOpenFoodFacts(maxPages = 10): Promise<ScraperResult> {
  const start = Date.now();
  const products: ScrapedProduct[] = [];
  const errors: string[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const rows = await fetchPage(page);
    if (!rows) {
      errors.push(`page ${page}: no response`);
      break;
    }
    for (const row of rows) {
      const mapped = mapProduct(row);
      if (mapped) products.push(mapped);
    }
    if (rows.length < PAGE_SIZE) break;
    await sleep(PAGE_DELAY_MS);
  }

  return {
    source: "openfoodfacts",
    url: BASE,
    products,
    totalFound: products.length,
    errors,
    duration: Date.now() - start,
  };
}
