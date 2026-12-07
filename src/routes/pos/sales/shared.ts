// Shared helpers for the POS sales routes: the sale view model (receipt, lists).
import { normalizeSaleUnit } from "../../../lib/pos-catalog";
import { roundMoney } from "../../../lib/pos-sales";
import { isMissingReturnsSchema } from "../../../lib/pos-sale-returns-db";
import { supabaseAdmin } from "../../../lib/supabase";
import type { POS_CANCEL_REASONS } from "../../../validators/pos-sales";

const RETURN_COLUMNS = "id, created_at, staff_name, reason, note, restock, lines, amount, refund_cash, refund_credit";

/** The sale columns; `returned` adds the partial-return columns, `returns` embeds the returns (migration 20261213130000). */
const saleSelect = (opts: { returned: boolean; returns: boolean }) => `id, receipt_no, sale_date, total_amount, discount, payment_type, amount_paid, due_date,
  customer_id, staff_id, created_at,
  cancelled_at, cancelled_by_name, cancel_reason, cancel_note, refund_cash, refund_credit${opts.returned ? ", returned_amount" : ""},
  customer:pos_customers(id, name, phone),
  staff:pos_staff!staff_id(name),
  items:pos_sale_items(id, product_id, pack_id, pack_items, product_title, quantity, price, discount, unit_cost${opts.returned ? ", returned_quantity" : ""}, created_at, product:store_products(sale_unit))${opts.returns ? `,
  returns:pos_sale_returns(${RETURN_COLUMNS})` : ""}`;

/** Works before the returns migration is applied (used by the sale-completing route). */
export const SALE_SELECT = saleSelect({ returned: false, returns: false });
/** List shape: + returned_amount / returned_quantity. Fall back to SALE_SELECT on isMissingReturnsSchema. */
export const SALE_SELECT_RETURNED = saleSelect({ returned: true, returns: false });
/** Detail shape: + the returns. Fall back to SALE_SELECT on isMissingReturnsSchema. */
export const SALE_SELECT_WITH_RETURNS = saleSelect({ returned: true, returns: true });

/** The store owner's display name (snapshot on a cancelled sale / a return). */
export const ownerDisplayName = (u: { first_name?: string | null; last_name?: string | null } | undefined) =>
  [u?.first_name, u?.last_name].filter(Boolean).join(" ").trim() || "Owner";

const num = (v: unknown) => Number(v ?? 0);

/** The pack_items snapshot without the cost (never sent to the till). */
const toPackContents = (items: any[]) =>
  items.map((p) => ({ product_id: (p.product_id as string | null) ?? null, name: String(p.name ?? ""), quantity: num(p.quantity), free_qty: num(p.free_qty) }));

/** The cancel / refund audit fields of a pos_sales row (all null while the sale stands). */
export function toCancellation(row: any) {
  return {
    cancelled_at: (row.cancelled_at as string | null) ?? null,
    cancelled_by_name: (row.cancelled_by_name as string | null) ?? null,
    cancel_reason: (row.cancel_reason as (typeof POS_CANCEL_REASONS)[number] | null) ?? null,
    cancel_note: (row.cancel_note as string | null) ?? null,
    refund_cash: row.refund_cash == null ? null : num(row.refund_cash),
    refund_credit: row.refund_credit == null ? null : num(row.refund_credit),
  };
}

/** The pos_sale_returns rows of a sale (oldest first); [] when not selected / migration not applied. */
export function toSaleReturns(rows: unknown) {
  if (!Array.isArray(rows)) return [];
  return [...rows]
    .sort((a: any, b: any) => String(a.created_at).localeCompare(String(b.created_at)))
    .map((r: any) => ({
      id: r.id as string,
      created_at: r.created_at as string,
      staff_name: (r.staff_name as string | null) ?? null,
      reason: r.reason as "customer_return" | "wrong_items" | "damaged" | "other",
      note: (r.note as string | null) ?? null,
      restock: r.restock !== false,
      lines: (Array.isArray(r.lines) ? r.lines : []).map((l: any) => ({
        sale_item_id: String(l.sale_item_id),
        product_id: (l.product_id as string | null) ?? null,
        title: String(l.title ?? ""),
        quantity: num(l.quantity),
        unit_price: num(l.unit_price),
        amount: num(l.amount),
      })),
      amount: num(r.amount),
      refund_cash: num(r.refund_cash),
      refund_credit: num(r.refund_credit),
    }));
}

/** One sale of this store with its returns, in the PosSale shape. null when it does not exist. Tolerates the migration not being applied. */
export async function loadSaleWithReturns(storeId: string, saleId: string) {
  const run = (select: string) => supabaseAdmin.from("pos_sales").select(select).eq("id", saleId).eq("store_id", storeId).maybeSingle();
  let { data, error } = await run(SALE_SELECT_WITH_RETURNS);
  if (error && isMissingReturnsSchema(error)) ({ data, error } = await run(SALE_SELECT));
  if (error) throw new Error(error.message);
  return (data as any) ?? null;
}

/** A pos_sales row (SALE_SELECT) -> the API's PosSale. Cost snapshots only for owner/manager. */
export function toPosSale(row: any, opts: { showCost: boolean }) {
  const total = num(row.total_amount);
  const discount = num(row.discount);
  const finalAmount = roundMoney(total - discount);
  const paid = num(row.amount_paid);
  const items = [...(row.items ?? [])]
    .sort((a: any, b: any) => String(a.created_at).localeCompare(String(b.created_at)))
    .map((i: any) => ({
      id: i.id,
      product_id: i.product_id ?? null,
      pack_id: i.pack_id ?? null,
      pack_items: Array.isArray(i.pack_items) ? toPackContents(i.pack_items) : null,
      product_title: i.product_title,
      unit: i.pack_items ? "pack" : (normalizeSaleUnit(i.product?.sale_unit) ?? "each"),
      quantity: num(i.quantity),
      price: num(i.price),
      discount: num(i.discount),
      unit_cost: opts.showCost && i.unit_cost != null ? num(i.unit_cost) : null,
      returned_quantity: num(i.returned_quantity),
    }));
  return {
    id: row.id as string,
    receipt_no: row.receipt_no as string,
    sale_date: row.sale_date as string,
    total_amount: total,
    discount,
    final_amount: finalAmount,
    payment_type: row.payment_type as "cash" | "card" | "credit",
    amount_paid: paid,
    debt: Math.max(0, roundMoney(finalAmount - paid)),
    due_date: (row.due_date as string | null) ?? null,
    customer_id: (row.customer_id as string | null) ?? null,
    customer: row.customer ? { id: row.customer.id, name: row.customer.name, phone: row.customer.phone ?? null } : null,
    staff_id: (row.staff_id as string | null) ?? null,
    staff_name: (row.staff?.name as string | undefined) ?? null,
    ...toCancellation(row),
    returned_amount: num(row.returned_amount),
    returns: toSaleReturns(row.returns),
    items,
  };
}

/** Shop details for the receipt header (store name/logo/phone + invoice settings). */
export async function loadSaleStore(storeId: string) {
  const { data } = await supabaseAdmin.from("stores").select("name, logo, phone, pos_settings").eq("id", storeId).maybeSingle();
  return {
    name: (data?.name as string) ?? "",
    logo: (data?.logo as string | null) ?? null,
    phone: (data?.phone as string | null) ?? null,
    pos_settings: ((data?.pos_settings as Record<string, unknown> | null) ?? {}) as Record<string, unknown>,
  };
}
