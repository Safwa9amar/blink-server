// Pure rules for POS suppliers / purchase orders / direct purchases. The balance and
// stock mutations themselves run in SQL (supabase/migrations/20261129121040_pos_suppliers.sql);
// these helpers shape the input, mirror the rules for validation, and map SQL errors.

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const round3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

/** Selling-price markup applied when a direct purchase asks the till price to follow cost. */
export const DIRECT_PURCHASE_MARKUP = 1.2;

export interface OrderLine {
  product_id: string;
  quantity: number;
  cost_price: number;
}

/** Line total (cost × qty) rounded to the cent. */
export const lineTotal = (l: { quantity: number; cost_price: number }) => round2(round2(l.cost_price) * round3(l.quantity));

/** Sum of line totals, rounded once per line then summed (matches the SQL). */
export const orderTotal = (lines: { quantity: number; cost_price: number }[]) =>
  round2(lines.reduce((t, l) => t + lineTotal(l), 0));

export interface ReceiptLine {
  item_id: string;
  received_now: number;
}

/**
 * Merges entries naming the same order line (summing them) and drops non-positive ones,
 * so over-receipt is checked once per line.
 */
export function aggregateReceipts(lines: ReceiptLine[]): ReceiptLine[] {
  const sums = new Map<string, number>();
  for (const l of lines) {
    const q = Number(l.received_now);
    if (!Number.isFinite(q) || q <= 0) continue;
    sums.set(l.item_id, round3((sums.get(l.item_id) ?? 0) + q));
  }
  return [...sums].map(([item_id, received_now]) => ({ item_id, received_now }));
}

/** Units still to arrive on a line. */
export const remainingQuantity = (item: { quantity: number; received_quantity: number }) =>
  Math.max(0, round3(item.quantity - item.received_quantity));

export type PurchaseOrderStatus = "pending" | "partially_received" | "completed" | "cancelled";

/** Status after a receipt: completed only when every line has arrived in full. */
export function statusAfterReceipt(items: { quantity: number; received_quantity: number }[]): PurchaseOrderStatus {
  return items.every((i) => i.received_quantity >= i.quantity) ? "completed" : "partially_received";
}

/** Only an untouched pending order can be edited or deleted. */
export const canModifyOrder = (status: PurchaseOrderStatus, items: { received_quantity: number }[]) =>
  status === "pending" && !items.some((i) => i.received_quantity > 0);

/** A direct purchase can be reversed only if no product has been sold below the quantity it added. */
export function canReverseDirectPurchase(
  lines: { product_id: string; quantity: number }[],
  stockByProduct: Map<string, number>
): { ok: true } | { ok: false; product_id: string; stock: number; needed: number } {
  const need = new Map<string, number>();
  for (const l of lines) need.set(l.product_id, round3((need.get(l.product_id) ?? 0) + l.quantity));
  for (const [product_id, needed] of need) {
    const stock = stockByProduct.get(product_id) ?? 0;
    if (stock < needed) return { ok: false, product_id, stock, needed };
  }
  return { ok: true };
}

/** Till price that follows a purchase cost. */
export const markupPrice = (cost: number) => round2(cost * DIRECT_PURCHASE_MARKUP);

// ─── SQL error mapping ──────────────────────────────────────────────
const MESSAGES: Record<string, { status: 400 | 404 | 409; message: string }> = {
  invalid_amount: { status: 400, message: "Amount must be positive." },
  reason_required: { status: 400, message: "Reason is required." },
  supplier_not_found: { status: 404, message: "Supplier not found or access denied." },
  payment_not_found: { status: 404, message: "Payment not found or access denied." },
  credit_not_found: { status: 404, message: "Credit not found or access denied." },
  supplier_mismatch: { status: 400, message: "Cannot change the supplier of an entry." },
  empty_order: { status: 400, message: "Order must have at least one item." },
  invalid_item: { status: 400, message: "Invalid item quantity or cost." },
  product_not_found: { status: 400, message: "One or more products were not found or do not belong to you." },
  po_not_found: { status: 404, message: "Purchase order not found or access denied." },
  po_not_pending: { status: 400, message: "Only PENDING purchase orders can be changed." },
  po_has_received: { status: 400, message: "This purchase order already has received stock and cannot be changed." },
  po_cancelled: { status: 400, message: "This purchase order was cancelled." },
  nothing_to_receive: { status: 400, message: "Enter the quantity received for at least one item." },
  item_not_found: { status: 400, message: "Item not found in this purchase order." },
  over_receive: { status: 400, message: "Cannot receive more items than ordered." },
  purchase_not_found: { status: 404, message: "Purchase not found or access denied." },
  scan_not_found: { status: 404, message: "Invoice scan not found or access denied." },
  scan_not_ready: { status: 409, message: "This invoice scan was already saved or discarded." },
  supplier_required: { status: 400, message: "Choose a supplier (or give the new supplier a name and phone)." },
  invalid_kind: { status: 400, message: "Choose supplier purchase or direct purchase." },
  stock_too_low: { status: 409, message: "Cannot delete this purchase: stock was sold since. Adjust the stock first." },
};

/** `code:over_receive:Rice` → `{ code, arg, status, message }`; null when the text is not one of ours. */
export function mapPurchaseError(text: string | null | undefined) {
  const m = /code:([a-z_]+)(?::(.*))?/.exec(text ?? "");
  if (!m) return null;
  const known = MESSAGES[m[1]];
  if (!known) return null;
  const arg = m[2];
  let message = known.message;
  if (m[1] === "over_receive" && arg) message = `Cannot receive more items than ordered for ${arg}.`;
  if (m[1] === "stock_too_low" && arg) {
    const [title, stock, needed] = arg.split(":");
    message = `Cannot delete this purchase: ${title} has only ${Number(stock)} in stock but ${Number(needed)} would be removed. Adjust the stock first.`;
  }
  return { code: m[1], arg, status: known.status, message };
}
