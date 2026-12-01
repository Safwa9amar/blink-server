import { supabaseAdmin } from "./supabase";

/** Same columns as the merchant library list (GET /merchant/library). */
export const LIBRARY_COLUMNS =
  "id, name_en, name_fr, name_ar, description_en, description_fr, description_ar, barcode, brand, category, unit, sold_by, photos";

export type LibraryHit = { id: string; match: "barcode" | "name"; score: number };

/**
 * Published library products matching a barcode (exact) and / or a name + brand
 * (similar), best first — the `match_library_products` SQL function.
 */
export async function matchLibrary(
  input: { barcode?: string | null; name?: string | null; brand?: string | null },
  limit = 5
): Promise<LibraryHit[]> {
  const barcode = (input.barcode ?? "").trim();
  const name = (input.name ?? "").trim();
  if (!barcode && !name) return [];
  const { data, error } = await supabaseAdmin.rpc("match_library_products", {
    p_barcode: barcode,
    p_name: name,
    p_brand: (input.brand ?? "").trim(),
    p_limit: limit,
  } as any);
  if (error) throw new Error(`[library-match] rpc failed: ${error.message}`);
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id as string,
    match: r.match as "barcode" | "name",
    score: Number(r.score),
  }));
}

/** Loads rows by id and returns them in the order of `hits`, each merged with its match info. */
export async function withLibraryRows<T extends Record<string, any>>(
  hits: LibraryHit[],
  columns: string
): Promise<Array<T & { match: LibraryHit["match"]; score: number }>> {
  if (hits.length === 0) return [];
  const { data, error } = await supabaseAdmin
    .from("library_products")
    .select(columns)
    .in("id", hits.map((h) => h.id));
  if (error) throw new Error(`[library-match] load failed: ${error.message}`);
  const byId = new Map(((data ?? []) as any[]).map((r) => [r.id as string, r as T]));
  return hits.flatMap((h) => {
    const row = byId.get(h.id);
    return row ? [{ ...row, match: h.match, score: h.score }] : [];
  });
}

/** Filters + paging for a library browse/search screen. */
export interface LibrarySearchOptions {
  q?: string | null;
  category?: string | null;
  soldBy?: "unit" | "weight" | null;
  /** Default "published" (what merchants see); null/"" = any status (staff). */
  status?: string | null;
  source?: string | null;
  limit: number;
  offset?: number;
}

/**
 * Library rows for a browse/search screen, one page at a time, with the total
 * matching count. Everything goes through `search_library()` (migration
 * 20261201160000): folded text in any app language, whole-word hits first
 * (Arabic prefixes و/ب/ل/ك/ف + ال understood), then partial, then typo-tolerant
 * matches; without a query, most-stocked items first. Rows come back in rank order.
 */
export async function searchLibrary<T extends Record<string, any>>(
  columns: string,
  opts: LibrarySearchOptions
): Promise<{ data: T[]; total: number; error: string | null }> {
  const { data: hits, error } = await supabaseAdmin.rpc("search_library", {
    p_q: (opts.q ?? "").trim(),
    p_category: opts.category || null,
    p_status: opts.status === undefined ? "published" : opts.status || null,
    p_sold_by: opts.soldBy || null,
    p_source: opts.source || null,
    p_limit: opts.limit,
    p_offset: opts.offset ?? 0,
  } as any);
  if (error) return { data: [], total: 0, error: error.message };
  const rows = (hits ?? []) as { id: string; total: number | string }[];
  const total = rows.length ? Number(rows[0].total) : 0;
  const ids = rows.map((h) => h.id);
  if (!ids.length) return { data: [], total, error: null };
  const { data, error: rowsError } = await supabaseAdmin.from("library_products").select(columns).in("id", ids);
  if (rowsError) return { data: [], total: 0, error: rowsError.message };
  const byId = new Map(((data ?? []) as any[]).map((r) => [r.id as string, r as T]));
  return { data: ids.flatMap((id) => byId.get(id) ?? []), total, error: null };
}
