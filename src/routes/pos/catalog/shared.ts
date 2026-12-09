// Shared helpers for the POS catalog routes. The catalog is the Blink store's
// `store_products` (+ `pos_barcodes`); see lib/pos-catalog.ts.
import type { Context } from "hono";
import { toPosProduct, type PosProductCosts, type PosProductRow } from "../../../lib/pos-catalog";
import { supabaseAdmin } from "../../../lib/supabase";
import { canSeeCosts } from "../../../lib/pos-permissions";
import { getPos } from "../../../middleware/pos-auth";
import type { AuthEnv } from "../../../middleware/auth";

export const PRODUCT_SELECT = "*, barcodes:pos_barcodes(code, created_at, is_pack)";

/** The owner and staff holding `see_costs` (managers by default) see buying prices; the others never do. */
export const canSeeCost = (c: Context<AuthEnv>) => canSeeCosts(getPos(c).staff);

export const productDto = (c: Context<AuthEnv>, row: unknown) =>
  toPosProduct(row as PosProductRow, { showCost: canSeeCost(c) });

/** Product DTOs with the batch-derived cost fields (one pos_product_cost_summary call for the lot). */
export async function productDtos(c: Context<AuthEnv>, rows: unknown[]) {
  const showCost = canSeeCost(c);
  const byId = new Map<string, PosProductCosts>();
  const ids = (rows as { id: string }[]).map((r) => r.id);
  if (ids.length) {
    // Chunked: the id list travels in the RPC body, keep each call modest.
    for (let i = 0; i < ids.length; i += 1000) {
      const { data, error } = await supabaseAdmin.rpc("pos_product_cost_summary", {
        p_store: getPos(c).storeId,
        p_ids: ids.slice(i, i + 1000),
      });
      if (error) console.error("[pos cost summary]", error.message);
      for (const r of (data ?? []) as any[]) {
        byId.set(r.product_id, {
          avg_cost: r.avg_cost == null ? null : Number(r.avg_cost),
          unknown_qty: Number(r.unknown_qty ?? 0),
          next_expiry: r.next_expiry ?? null,
        });
      }
    }
  }
  return (rows as PosProductRow[]).map((r) => toPosProduct(r, { showCost, costs: byId.get(r.id) ?? null }));
}

/** PostgREST caps a response at 1000 rows: page through until `limit` or the end. */
export async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  limit = 5000,
  offset = 0
): Promise<T[]> {
  const out: T[] = [];
  const size = 1000;
  for (let from = offset; out.length < limit; from += size) {
    const { data, error } = await page(from, from + Math.min(size, limit - out.length) - 1);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if ((data?.length ?? 0) < size) break;
  }
  return out.slice(0, limit);
}

/** One product of this store (with its barcodes), or null. */
export async function loadProduct(storeId: string, id: string) {
  const { data } = await supabaseAdmin
    .from("store_products")
    .select(PRODUCT_SELECT)
    .eq("id", id)
    .eq("store_id", storeId)
    .maybeSingle();
  return (data as (PosProductRow & Record<string, any>) | null) ?? null;
}

/** The store's category list: its menu order first, then categories only products use. */
export async function categoryList(storeId: string) {
  const [{ data: store }, rows] = await Promise.all([
    supabaseAdmin.from("stores").select("menu_categories").eq("id", storeId).maybeSingle(),
    fetchAll<{ category: string | null }>((f, t) =>
      supabaseAdmin.from("store_products").select("category").eq("store_id", storeId).order("id").range(f, t) as any
    ),
  ]);
  const menu = ((store?.menu_categories as { id: string; title: string }[] | null) ?? []).map((m) => m.title);
  const counts = new Map<string, number>();
  for (const p of rows) if (p.category) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  const names = [...menu];
  for (const name of counts.keys()) if (!names.includes(name)) names.push(name);
  return { menu, categories: names.map((name) => ({ id: name, name, product_count: counts.get(name) ?? 0 })) };
}
