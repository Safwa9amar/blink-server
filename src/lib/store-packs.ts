// Loads a store's packs as customers can buy them. GET
// /marketplace/stores/{id}/packs and POST /orders (pack lines) both go
// through here, so an order is checked against exactly what the store page
// showed. Pricing is pure: src/lib/pack-pricing.ts.
import { pricePacks, type CustomerPack, type PackChannel, type PackProductLike, type PackRowLike } from "./pack-pricing";
import { supabaseAdmin } from "./supabase";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PACK_COLUMNS = "id, store_id, name, description, image, items, discount_enabled, discount_percent, free_delivery, created_at";
const PACK_CHANNEL_COLUMNS = "sell_online, sell_pos, pos_discount_percent";

/** A select failed because a column is not there yet (migration 20261212120000 not applied). */
function isMissingColumn(error: { code?: string; message: string }): boolean {
  return error.code === "42703" || /does not exist/i.test(error.message);
}

/**
 * The store's sellable packs on a channel, priced, best savings first. Only
 * `active` packs sold on that channel (`sell_online` / `sell_pos`).
 * - "online" (default; marketplace, customer orders): every product must be
 *   visible to customers (same rule as GET /stores/{id}/products: this
 *   store's, available, approved, price > 0), priced at `price`.
 * - "pos" (the till): products are this store's with a till price > 0
 *   (`pos_price ?? price`), which is the unit price; availability and review
 *   don't apply at the till. The discount is `pos_discount_percent` when set.
 * `packIds` narrows the lookup (order creation). Throws on a query error.
 * Before the channel migration is applied the packs are read without the new
 * columns and count as sold on both channels at the online discount.
 */
export async function loadVisiblePacks(
  storeId: string,
  packIds?: string[],
  channel: PackChannel = "online"
): Promise<CustomerPack[]> {
  if (packIds && packIds.length === 0) return [];

  const fetchPacks = async (columns: string) => {
    let query = supabaseAdmin.from("store_packs").select(columns).eq("store_id", storeId).eq("status", "active");
    if (packIds) query = query.in("id", packIds);
    return query;
  };
  let { data: packs, error } = await fetchPacks(`${PACK_COLUMNS}, ${PACK_CHANNEL_COLUMNS}`);
  if (error && isMissingColumn(error)) ({ data: packs, error } = await fetchPacks(PACK_COLUMNS));
  if (error) throw new Error(error.message);
  if (!packs?.length) return [];

  // Pack items name products by a free-form string; a non-uuid can't match a
  // product (and would fail the uuid `in` filter), so its pack is just dropped.
  const productIds = [
    ...new Set(
      (packs as unknown as PackRowLike[]).flatMap((p) => (p.items ?? []).map((i) => i.product_id)).filter((id) => UUID.test(id))
    ),
  ];
  if (!productIds.length) return [];

  if (channel === "pos") {
    const fetchProducts = (columns: string) =>
      supabaseAdmin.from("store_products").select(columns).eq("store_id", storeId).in("id", productIds);
    const { data: rows, error: productsError } = await fetchProducts("id, title, price, pos_price, image, photos, unit");
    if (productsError) throw new Error(productsError.message);
    const products: PackProductLike[] = ((rows ?? []) as unknown as (PackProductLike & { pos_price?: number | string | null })[])
      .map(({ pos_price, ...p }) => ({ ...p, price: Number(pos_price ?? p.price) }))
      .filter((p) => p.price > 0);
    return pricePacks(packs as unknown as PackRowLike[], products, "pos");
  }

  const { data: products, error: productsError } = await supabaseAdmin
    .from("store_products")
    .select("id, title, price, image, photos, unit")
    .eq("store_id", storeId)
    .eq("is_available", true)
    .eq("review_status", "approved")
    .gt("price", 0)
    .in("id", productIds);
  if (productsError) throw new Error(productsError.message);

  return pricePacks(packs as unknown as PackRowLike[], products ?? [], "online");
}
