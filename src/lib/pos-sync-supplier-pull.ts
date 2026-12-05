// Blink POS offline sync — what stage 3B adds to the till's copy (appended to PULL_TABLES in pos-sync-pull.ts).
// All delta tables (rows changed since the cursor, paged by id, deletes from pos_tombstones), none restricted:
// the online endpoints give suppliers, their balances, order lines with their cost and direct purchases to every
// till role (`gate()`), so the copy does too (making them owner/manager-only later is `restricted: "cost"`).
//   suppliers          pos_suppliers (balance included: it is what the shop owes)
//   supplier_payments  pos_supplier_payments
//   supplier_credits   pos_supplier_credits (read-only on the till; credits stay online-only)
//   purchase_orders    pos_purchase_orders with `items` (a receipt always updates the order row, so its updated_at covers its lines)
//   direct_purchases   pos_direct_purchases with `items`
// Nothing is imported from pos-sync-pull.ts at run time (that file imports this one), so the page size is repeated.
import type { PullTable } from "./pos-sync-pull";
import { supabaseAdmin } from "./supabase";

/** Same value as PULL_PAGE (PostgREST caps a response at 1000 rows); checked against it in the tests. */
export const SUPPLIER_PULL_PAGE = 1000;

const num = (v: unknown) => Number(v ?? 0);
const nnum = (v: unknown) => (v == null ? null : Number(v));
const byCreated = (a: any, b: any) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) || String(a.id).localeCompare(String(b.id));

export function toLocalSupplier(r: any) {
  return {
    id: r.id as string,
    name: r.name as string,
    contact_name: (r.contact_name ?? null) as string | null,
    email: (r.email ?? null) as string | null,
    phone: r.phone as string,
    address: (r.address ?? null) as string | null,
    tax_id: (r.tax_id ?? null) as string | null,
    balance: num(r.balance),
    category: (r.category ?? null) as string | null,
    payment_terms: (r.payment_terms ?? null) as string | null,
    delivery_schedule: (r.delivery_schedule ?? null) as string | null,
    communication_channel: (r.communication_channel ?? null) as string | null,
    status: r.status as string,
    logo_url: (r.logo_url ?? null) as string | null,
    contract_start_date: (r.contract_start_date ?? null) as string | null,
    contract_end_date: (r.contract_end_date ?? null) as string | null,
    monthly_supply_quota: nnum(r.monthly_supply_quota),
    quality_rating: nnum(r.quality_rating),
    notes: (r.notes ?? null) as string | null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
  };
}

export function toLocalPayment(r: any) {
  return {
    id: r.id as string,
    supplier_id: r.supplier_id as string,
    amount: num(r.amount),
    payment_date: r.payment_date as string,
    notes: (r.notes ?? null) as string | null,
    staff_id: (r.staff_id ?? null) as string | null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
  };
}

export function toLocalCredit(r: any) {
  return {
    id: r.id as string,
    supplier_id: r.supplier_id as string,
    amount: num(r.amount),
    reason: r.reason as string,
    adjustment_date: r.adjustment_date as string,
    staff_id: (r.staff_id ?? null) as string | null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
  };
}

export function toLocalPurchaseOrder(r: any) {
  return {
    id: r.id as string,
    supplier_id: r.supplier_id as string,
    order_date: r.order_date as string,
    expected_delivery_date: (r.expected_delivery_date ?? null) as string | null,
    status: r.status as string,
    total_cost: num(r.total_cost),
    notes: (r.notes ?? null) as string | null,
    staff_id: (r.staff_id ?? null) as string | null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    items: ([...(r.items ?? [])] as any[]).sort(byCreated).map((i) => ({
      id: i.id as string,
      product_id: (i.product_id ?? null) as string | null,
      product_title: i.product_title as string,
      quantity: num(i.quantity),
      received_quantity: num(i.received_quantity),
      cost_price: num(i.cost_price),
    })),
  };
}

export function toLocalDirectPurchase(r: any) {
  return {
    id: r.id as string,
    vendor_name: (r.vendor_name ?? null) as string | null,
    notes: (r.notes ?? null) as string | null,
    total_cost: num(r.total_cost),
    purchase_date: r.purchase_date as string,
    staff_id: (r.staff_id ?? null) as string | null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    items: ([...(r.items ?? [])] as any[]).sort(byCreated).map((i) => ({
      id: i.id as string,
      product_id: (i.product_id ?? null) as string | null,
      product_title: i.product_title as string,
      quantity: num(i.quantity),
      cost_price: num(i.cost_price),
    })),
  };
}

function delta(name: string, table: string, columns: string, map: (r: any) => Record<string, unknown>): PullTable {
  return {
    name,
    tombstones: table,
    async load({ storeId, since, after }) {
      let q = supabaseAdmin.from(table).select(columns).eq("store_id", storeId);
      if (since) q = q.gte("updated_at", since);
      if (after) q = q.gt("id", after);
      const { data, error } = await q.order("id").limit(SUPPLIER_PULL_PAGE);
      if (error) throw new Error(error.message);
      return ((data ?? []) as any[]).map(map);
    },
  };
}

export const SUPPLIER_PULL_TABLES: PullTable[] = [
  delta(
    "suppliers",
    "pos_suppliers",
    "id, name, contact_name, email, phone, address, tax_id, balance, category, payment_terms, delivery_schedule, communication_channel, status, logo_url, contract_start_date, contract_end_date, monthly_supply_quota, quality_rating, notes, created_at, updated_at",
    toLocalSupplier
  ),
  delta("supplier_payments", "pos_supplier_payments", "id, supplier_id, amount, payment_date, notes, staff_id, created_at, updated_at", toLocalPayment),
  delta("supplier_credits", "pos_supplier_credits", "id, supplier_id, amount, reason, adjustment_date, staff_id, created_at, updated_at", toLocalCredit),
  delta(
    "purchase_orders",
    "pos_purchase_orders",
    "id, supplier_id, order_date, expected_delivery_date, status, total_cost, notes, staff_id, created_at, updated_at, items:pos_purchase_order_items(id, product_id, product_title, quantity, received_quantity, cost_price, created_at)",
    toLocalPurchaseOrder
  ),
  delta(
    "direct_purchases",
    "pos_direct_purchases",
    "id, vendor_name, notes, total_cost, purchase_date, staff_id, created_at, updated_at, items:pos_direct_purchase_items(id, product_id, product_title, quantity, cost_price, created_at)",
    toLocalDirectPurchase
  ),
];
