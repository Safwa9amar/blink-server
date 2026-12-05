// I/O half of matching: load suppliers / catalogue / aliases / barcodes / library, then run the pure
// matchers in match-core.ts over every line.
import { matchLibrary, withLibraryRows } from "../library-match";
import { normalizeSearch } from "../search-normalize";
import { supabaseAdmin } from "../supabase";
import {
  cleanName,
  matchLine,
  type CatalogProduct,
  type LineMatch,
  type SupplierRow,
} from "./match-core";
import { rawKey } from "./reconcile";
import type { ReconciledLine } from "./types";

export * from "./match-core";

// ─── I/O ────────────────────────────────────────────────────────────

const CATALOG_COLUMNS = "id,title,brand,barcode,image,stock,cost_price,pos_price,sale_unit";
/** Safety cap on the catalogue pulled into memory for fuzzy matching (10 pages). */
const CATALOG_CAP = 10_000;

export async function loadSuppliers(storeId: string): Promise<SupplierRow[]> {
  const { data } = await supabaseAdmin.from("pos_suppliers").select("id,name,phone,tax_id,balance").eq("store_id", storeId).limit(2000);
  return (data ?? []) as SupplierRow[];
}

export async function loadCatalog(storeId: string): Promise<CatalogProduct[]> {
  const out: CatalogProduct[] = [];
  for (let from = 0; from < CATALOG_CAP; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from("store_products")
      .select(CATALOG_COLUMNS)
      .eq("store_id", storeId)
      .order("id")
      .range(from, from + 999);
    if (error) throw new Error(`[invoice-scan] catalogue: ${error.message}`);
    out.push(...((data ?? []) as CatalogProduct[]));
    if ((data?.length ?? 0) < 1000) break;
  }
  return out;
}

async function loadAliases(storeId: string, supplierId: string | null, vendorKey: string, keys: string[]) {
  const map = new Map<string, { product_id: string; pack_size: number }>();
  if (!keys.length) return map;
  let q = supabaseAdmin
    .from("pos_supplier_aliases")
    .select("raw_key,product_id,pack_size,hits")
    .eq("store_id", storeId)
    .in("raw_key", keys);
  q = supplierId ? q.eq("supplier_id", supplierId) : q.is("supplier_id", null).eq("vendor_key", vendorKey);
  const { data } = await q.order("hits", { ascending: true });
  for (const r of (data ?? []) as any[]) map.set(r.raw_key, { product_id: r.product_id, pack_size: Number(r.pack_size) || 1 });
  return map;
}

async function loadBarcodes(storeId: string, codes: string[]) {
  const map = new Map<string, string>();
  if (!codes.length) return map;
  const { data } = await supabaseAdmin.from("pos_barcodes").select("code,product_id").eq("store_id", storeId).in("code", codes);
  for (const r of (data ?? []) as any[]) map.set(r.code, r.product_id);
  return map;
}

/** Library suggestion for a line nothing in the store matched (best-effort; never throws). */
async function libraryFor(line: Pick<ReconciledLine, "raw_name" | "barcode">): Promise<LineMatch["library"]> {
  try {
    const hits = await matchLibrary({ barcode: line.barcode, name: cleanName(line.raw_name) || line.raw_name }, 3);
    const best = hits.find((h) => h.match === "barcode" || h.score >= 0.45);
    if (!best) return null;
    const rows = await withLibraryRows<any>([best], "id,name_en,name_fr,name_ar,photos");
    const r = rows[0];
    if (!r) return null;
    return { id: r.id, title: r.name_en || r.name_fr || r.name_ar || "", image_url: (r.photos ?? [])[0] ?? null };
  } catch (e: any) {
    console.error("[invoice-scan] library match:", e?.message);
    return null;
  }
}

/** Match every line; returns the per-line match and the alias' pack size when it applies. */
export async function matchLines(
  storeId: string,
  who: { supplierId: string | null; vendorName: string | null },
  lines: ReconciledLine[]
): Promise<{ match: LineMatch; alias_pack: number | null }[]> {
  const vendorKey = who.supplierId ? "" : normalizeSearch(who.vendorName);
  const [catalog, aliases, barcodes] = await Promise.all([
    loadCatalog(storeId),
    loadAliases(storeId, who.supplierId, vendorKey, [...new Set(lines.map((l) => rawKey(l.raw_name)).filter(Boolean))]),
    loadBarcodes(storeId, [...new Set(lines.map((l) => l.barcode?.trim()).filter((c): c is string => !!c))]),
  ]);
  const byId = new Map(catalog.map((p) => [p.id, p]));
  const results = lines.map((l) => matchLine(l, { catalog, byId, aliases, barcodes }));
  // Library lookups for what the store does not have, a few at a time.
  const todo = results.map((r, i) => (r.match.status === "new" ? i : -1)).filter((i) => i >= 0);
  for (let i = 0; i < todo.length; i += 5) {
    await Promise.all(
      todo.slice(i, i + 5).map(async (idx) => {
        results[idx].match.library = await libraryFor(lines[idx]);
      })
    );
  }
  return results;
}
