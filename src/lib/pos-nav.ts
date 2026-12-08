// Pure rules behind GET /pos/nav (the POS sidebar counters).
import { isLowStock } from "./pos-catalog";
import { effective, type PermStaff } from "./pos-permissions";

/** Orders still in flight — the same set as GET /pos/orders/count. */
export const OPEN_ORDER_STATUSES = ["processing", "searching", "heading_to_store", "preparation", "pickup", "on_the_way"] as const;

/** An open order the merchant hasn't accepted or rejected yet. */
export const isPendingMerchantOrder = (merchantStatus: string | null | undefined) =>
  !merchantStatus || merchantStatus === "pending";

/** Products "running low": the same rule as /pos/catalog/products/low-stock. */
export function countLowStock(rows: { stock: unknown; min_stock: unknown }[]): number {
  return rows.filter((r) => isLowStock(Number(r.stock ?? 0), Number(r.min_stock ?? 0))).length;
}

/** Which counters a staff member sees (null = the owner), by permission: packs + the sync review are the catalog / settings admins'. */
export function navCountVisibilityFor(staff: PermStaff | null) {
  return { packs: effective(staff, "products_manage"), repairs: effective(staff, "repairs"), review: effective(staff, "settings") };
}

/** Which counters a till role may see (null = the owner). */
export function navCountVisibility(role: "manager" | "cashier" | "repair" | null) {
  return { packs: role === null || role === "manager", repairs: role !== "cashier" };
}
