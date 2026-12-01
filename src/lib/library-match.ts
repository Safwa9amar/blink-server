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

/**
 * Published library rows for a browse/search screen. Without a query: by
 * name. With one: ranked by `search_library_products` (folded text, whole-word
 * hits first, Arabic prefixes و/ب/ل/ك/ف + ال understood), rows in rank order.
 */
export async function searchLibrary<T extends Record<string, any>>(
  columns: string,
  opts: { q?: string | null; category?: string | null; limit: number }
): Promise<{ data: T[]; error: string | null }> {
  const q = (opts.q ?? "").trim();
  if (!q) {
    let query = supabaseAdmin
      .from("library_products")
      .select(columns)
      .eq("status", "published")
      .order("name_en", { ascending: true })
      .limit(opts.limit);
    if (opts.category) query = query.eq("category", opts.category);
    const { data, error } = await query;
    return { data: (data ?? []) as unknown as T[], error: error?.message ?? null };
  }
  const { data: hits, error } = await supabaseAdmin.rpc("search_library_products", {
    p_q: q,
    p_category: opts.category || null,
    p_limit: opts.limit,
  } as any);
  if (error) return { data: [], error: error.message };
  const ids = ((hits ?? []) as { id: string }[]).map((h) => h.id);
  if (!ids.length) return { data: [], error: null };
  const { data: rows, error: rowsError } = await supabaseAdmin.from("library_products").select(columns).in("id", ids);
  if (rowsError) return { data: [], error: rowsError.message };
  const byId = new Map(((rows ?? []) as any[]).map((r) => [r.id as string, r as T]));
  return { data: ids.flatMap((id) => byId.get(id) ?? []), error: null };
}
