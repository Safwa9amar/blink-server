// The packs a till can sell (GET /pos/sales/packs and the offline pull): active packs sold at the till, priced
// with the till prices and the till discount (channel "pos"), with how many the current stock can cover.
import { maxSellablePacks } from "./pos-sales";
import { loadVisiblePacks } from "./store-packs";
import { supabaseAdmin } from "./supabase";

export async function sellablePacks(storeId: string) {
  const packs = await loadVisiblePacks(storeId, undefined, "pos");
  const ids = [...new Set(packs.flatMap((p) => p.items.map((i) => i.product_id)))];
  const stock = new Map<string, number>();
  if (ids.length) {
    const { data, error } = await supabaseAdmin.from("store_products").select("id, stock").eq("store_id", storeId).in("id", ids);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) stock.set(r.id as string, Number(r.stock ?? 0));
  }
  return packs.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    image: p.image,
    price: p.price,
    original_price: p.original_price,
    savings: p.savings,
    discount_percent: p.discount_percent,
    item_count: p.item_count,
    max_sellable: maxSellablePacks(p.items, stock),
    items: p.items.map((i) => ({
      product_id: i.product_id,
      name: i.name,
      image: i.image,
      unit_price: i.unit_price,
      quantity: i.quantity,
      free_qty: i.free_qty,
      stock: stock.get(i.product_id) ?? 0,
    })),
  }));
}
