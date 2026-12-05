// Low-stock alert shared by every stock writer: Blink online orders
// (routes/orders/create.ts) and POS sales (routes/pos/sales). One notification
// to the store's merchant when a product's stock CROSSES to the threshold
// (it was above, it is now at or below), `payload.kind = "low_stock"`.
import { createNotification } from "./notifications";
import { isWeighedUnit } from "./pos-inventory";
import { supabaseAdmin } from "./supabase";

/** Default "running low" level when a product has no `min_stock` of its own. */
export const LOW_STOCK = 5;

/** The level at which a product counts as low: its own `min_stock`, else LOW_STOCK. */
export const lowStockThreshold = (minStock: number | string | null | undefined, saleUnit?: string | null) => {
  const m = Number(minStock ?? 0);
  if (m > 0) return m;
  // Weighed products (kg, l…) only alert when the merchant set a level.
  return isWeighedUnit(saleUnit) ? 0 : LOW_STOCK;
};

/** Pure: did the stock just fall through the threshold? (Already-low stock never re-alerts.) */
export const crossedLowStock = (before: number, after: number, threshold: number) =>
  before > threshold && after <= threshold;

/** 12.5 -> "12.5", 3 -> "3" (stock is numeric(12,3)). */
const fmt = (n: number) => String(Math.round(n * 1000) / 1000);

export interface StockChange {
  productId: string;
  /** Stock BEFORE the change that was just written. */
  before: number;
}

/**
 * Call AFTER the stock was decremented. Re-reads the products' current stock and
 * notifies the merchant for each one that crossed its low-stock threshold.
 * Never throws (an alert must not fail a sale).
 */
export async function notifyLowStock(storeId: string, changes: StockChange[]): Promise<void> {
  try {
    if (!changes.length) return;
    const before = new Map(changes.map((c) => [c.productId, Number(c.before)]));
    const { data } = await supabaseAdmin
      .from("store_products")
      .select("id, title, stock, min_stock, sale_unit, store:stores(owner_id, name)")
      .eq("store_id", storeId)
      .in("id", [...before.keys()]);
    for (const p of (data ?? []) as any[]) {
      const stock = Number(p.stock ?? 0);
      if (!p.store?.owner_id) continue;
      const threshold = lowStockThreshold(p.min_stock, p.sale_unit);
      if (!(threshold > 0)) continue;
      if (!crossedLowStock(before.get(p.id) ?? 0, stock, threshold)) continue;
      const left = fmt(stock);
      await createNotification({
        userId: p.store.owner_id,
        role: "merchant",
        type: "alert",
        title: "Item running low",
        description: `${p.title} at ${p.store.name}: ${left} left.`,
        contentFr: { title: "Stock faible", description: `${p.title} chez ${p.store.name} : ${left} restant(s).` },
        contentAr: { title: "مخزون منخفض", description: `${p.title} في ${p.store.name}: تبقى ${left}.` },
        payload: { kind: "low_stock", product_id: p.id, store_id: storeId, stock },
      }).catch(() => null);
    }
  } catch (e) {
    console.error("[low-stock]", e instanceof Error ? e.message : e);
  }
}
