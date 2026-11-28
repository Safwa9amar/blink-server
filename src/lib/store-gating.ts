// Private stores: pure helpers that apply an access map (storeId → StoreAccess)
// to customer-facing results. The map comes from `accessMapFor` (store-access.ts).
import { canSeeCatalog, type StoreAccess } from "./store-access";

export type AccessMap = Map<string, StoreAccess>;

/** A store missing from the map is treated as public (nothing to gate). */
export const canSeeStore = (access: AccessMap, storeId: string) =>
  canSeeCatalog(access.get(storeId) ?? "public");

/** Keep only the rows whose store the viewer can see the catalog of. */
export function filterVisibleByStore<T>(rows: T[], storeIdOf: (row: T) => string, access: AccessMap): T[] {
  return rows.filter((r) => canSeeStore(access, storeIdOf(r)));
}

/** Lookup of a product in a store the viewer can't see: no price, not orderable. */
export function lockProduct<P extends { price: unknown; blink_price?: unknown; is_available?: unknown }>(p: P) {
  return { ...p, price: null as null, blink_price: 0, is_available: false };
}

/** Lookup results: products of stores without access come back locked, others untouched. */
export function applyLookupAccess<P extends { store_id: string; price: unknown }>(products: P[], access: AccessMap) {
  return products.map((p) => (canSeeStore(access, p.store_id) ? p : lockProduct(p)));
}
