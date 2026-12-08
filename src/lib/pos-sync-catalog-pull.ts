// Blink POS offline sync — what stage 3A adds to the till's copy (appended to PULL_TABLES in pos-sync-pull.ts):
//   categories      replace   the store's category list (names are ids)
//   id_aliases      delta     ids a till invented that were merged into an existing row (the till re-keys)
//   product_costs   restricted  last / average cost, value at cost, unknown-cost units, next expiry
//   stock_batches   restricted  open batches + the last POS_SYNC_MOVEMENT_DAYS days
//   stock_movements restricted  the last POS_SYNC_MOVEMENT_DAYS days of the stock history
// "restricted: cost" tables go ONLY to the owner and managers, and ONLY when asked for by name
// (?table=…); the normal pull never carries them. Nothing here is imported from pos-sync-pull.ts (that file
// imports this one), so the page size is repeated and checked against PULL_PAGE in the tests.
import { categoryList } from "../routes/pos/catalog/shared";
import type { PosStaffRole } from "./pos-auth";
import { canSeeCosts, type Permissions } from "./pos-permissions";
import type { PullTable } from "./pos-sync-pull";
import { supabaseAdmin } from "./supabase";

/** Same value as PULL_PAGE (PostgREST caps a response at 1000 rows). */
export const CATALOG_PULL_PAGE = 1000;
/** Days of stock movements (and emptied batches) a till copies. */
export const MOVEMENT_DAYS = Number(process.env.POS_SYNC_MOVEMENT_DAYS ?? 30) || 30;
/** Rows of `pos_stock_batches` looked at to find the products whose batches changed (20 pages of 1000). */
const TOUCHED_MAX_PAGES = 20;
/** Product ids per `in (...)` request: keeps the URL short. */
const IN_CHUNK = 100;

const num = (v: unknown) => Number(v ?? 0);
const nnum = (v: unknown) => (v == null ? null : Number(v));
const windowStart = () => new Date(Date.now() - MOVEMENT_DAYS * 86_400_000).toISOString();

/** Who may receive the cost tables: the owner (no staff role) and staff holding `see_costs` (managers by default). */
export const costAccess = (role: PosStaffRole | null, permissions?: Permissions | null) => role === null || canSeeCosts({ role, permissions });

/** The cost picture of one product: last cost (the product row) + what the batches on the shelf say. */
export function toCostRow(
  product: { id: string; cost_price: unknown; updated_at: string },
  s: { avg_cost?: unknown; value_at_cost?: unknown; unknown_qty?: unknown; next_expiry?: unknown } | undefined
) {
  const last = Number(product.cost_price ?? 0);
  return {
    id: product.id,
    last_cost: last > 0 ? last : null,
    avg_cost: nnum(s?.avg_cost),
    value_at_cost: num(s?.value_at_cost),
    unknown_qty: num(s?.unknown_qty),
    next_expiry: (s?.next_expiry ?? null) as string | null,
    updated_at: product.updated_at,
  };
}

export function toLocalBatch(b: any) {
  return {
    id: b.id as string,
    product_id: b.product_id as string,
    received_qty: num(b.received_qty),
    remaining_qty: num(b.remaining_qty),
    covered_qty: num(b.covered_qty),
    unit_cost: nnum(b.unit_cost),
    expiry_date: (b.expiry_date ?? null) as string | null,
    source: b.source as string,
    source_id: (b.source_id ?? null) as string | null,
    supplier_id: (b.supplier_id ?? null) as string | null,
    received_at: b.received_at as string,
    updated_at: b.updated_at as string,
  };
}

export function toLocalMovement(m: any) {
  return {
    id: m.id as string,
    product_id: (m.product_id ?? null) as string | null,
    qty_change: num(m.qty_change),
    qty_before: num(m.qty_before),
    qty_after: num(m.qty_after),
    reason: m.reason as string,
    sub_reason: (m.sub_reason ?? null) as string | null,
    ref_type: (m.ref_type ?? null) as string | null,
    ref_id: (m.ref_id ?? null) as string | null,
    uncosted_qty: num(m.uncosted_qty),
    unknown_cost_qty: num(m.unknown_cost_qty),
    cost_total: num(m.cost_total),
    reversed_at: (m.reversed_at ?? null) as string | null,
    note: (m.note ?? null) as string | null,
    staff_id: (m.staff_id ?? null) as string | null,
    staff_name: (m.staff?.name ?? null) as string | null,
    created_at: m.created_at as string,
    updated_at: m.updated_at as string,
  };
}

const BATCH_COLS = "id, product_id, received_qty, remaining_qty, covered_qty, unit_cost, expiry_date, source, source_id, supplier_id, received_at, updated_at";

/**
 * The product ids to send in this page of `product_costs`: products changed since the cursor plus products whose
 * batches changed (a batch's cost or remaining quantity can change without the product row changing), ascending,
 * after `after`, at most one page. Null `since` = every product. If so many batches changed that they cannot all be
 * listed, every product after `after` is sent instead (correct, just bigger).
 */
export async function costProductIds(storeId: string, since: string | null, after: string | null): Promise<string[]> {
  const base = () => {
    let q = supabaseAdmin.from("store_products").select("id").eq("store_id", storeId);
    if (after) q = q.gt("id", after);
    return q;
  };
  if (!since) {
    const { data, error } = await base().order("id").limit(CATALOG_PULL_PAGE);
    if (error) throw new Error(error.message);
    return (data ?? []).map((r) => r.id as string);
  }
  const touched = new Set<string>();
  let overflow = false;
  for (let page = 0; page < TOUCHED_MAX_PAGES; page++) {
    const { data, error } = await supabaseAdmin
      .from("pos_stock_batches")
      .select("id, product_id")
      .eq("store_id", storeId)
      .gte("updated_at", since)
      .order("id")
      .range(page * CATALOG_PULL_PAGE, (page + 1) * CATALOG_PULL_PAGE - 1);
    if (error) throw new Error(error.message);
    for (const b of data ?? []) touched.add(b.product_id as string);
    if ((data?.length ?? 0) < CATALOG_PULL_PAGE) break;
    if (page === TOUCHED_MAX_PAGES - 1) overflow = true;
  }
  if (overflow) return costProductIds(storeId, null, after);
  const { data, error } = await base().gte("updated_at", since).order("id").limit(CATALOG_PULL_PAGE);
  if (error) throw new Error(error.message);
  const ids = new Set((data ?? []).map((r) => r.id as string));
  for (const id of touched) if (!after || id > after) ids.add(id);
  return [...ids].sort().slice(0, CATALOG_PULL_PAGE);
}

export const CATALOG_PULL_TABLES: PullTable[] = [
  {
    // The store's category list (menu order, empty categories included). Names are ids.
    name: "categories",
    replace: true,
    async load({ storeId }) {
      return (await categoryList(storeId)).categories;
    },
  },
  {
    // Ids a till invented that were merged into an existing row: the till re-keys its local row.
    name: "id_aliases",
    async load({ storeId, since, after }) {
      let q = supabaseAdmin
        .from("pos_sync_aliases")
        .select("client_id, server_id, entity, created_at")
        .eq("store_id", storeId)
        .in("entity", ["product", "supplier"]);
      if (since) q = q.gte("created_at", since);
      if (after) q = q.gt("client_id", after);
      const { data, error } = await q.order("client_id").limit(CATALOG_PULL_PAGE);
      if (error) throw new Error(error.message);
      return (data ?? []).map((a) => ({ id: a.client_id, server_id: a.server_id, entity: a.entity, created_at: a.created_at }));
    },
  },
  {
    name: "product_costs",
    restricted: "cost",
    async load({ storeId, since, after }) {
      const ids = await costProductIds(storeId, since, after);
      const products: { id: string; cost_price: unknown; updated_at: string }[] = [];
      for (let i = 0; i < ids.length; i += IN_CHUNK) {
        const { data, error } = await supabaseAdmin
          .from("store_products")
          .select("id, cost_price, updated_at")
          .eq("store_id", storeId)
          .in("id", ids.slice(i, i + IN_CHUNK));
        if (error) throw new Error(error.message);
        products.push(...((data ?? []) as typeof products));
      }
      products.sort((a, b) => (a.id < b.id ? -1 : 1));
      const { data: sums, error: sErr } = products.length
        ? await supabaseAdmin.rpc("pos_product_cost_summary", { p_store: storeId, p_ids: products.map((p) => p.id) })
        : { data: [], error: null };
      if (sErr) throw new Error(sErr.message);
      const byId = new Map(((sums ?? []) as any[]).map((s) => [s.product_id as string, s]));
      return products.map((p) => toCostRow(p, byId.get(p.id)));
    },
  },
  {
    name: "stock_batches",
    restricted: "cost",
    async load({ storeId, since, after }) {
      let q = supabaseAdmin.from("pos_stock_batches").select(BATCH_COLS).eq("store_id", storeId);
      // First pull: every batch still on the shelf, plus the ones received lately.
      q = since ? q.gte("updated_at", since) : q.or(`remaining_qty.gt.0,received_at.gte.${windowStart()}`);
      if (after) q = q.gt("id", after);
      const { data, error } = await q.order("id").limit(CATALOG_PULL_PAGE);
      if (error) throw new Error(error.message);
      return (data ?? []).map(toLocalBatch);
    },
  },
  {
    name: "stock_movements",
    restricted: "cost",
    async load({ storeId, since, after }) {
      let q = supabaseAdmin.from("pos_stock_movements").select("*, staff:pos_staff!staff_id(name)").eq("store_id", storeId);
      q = since ? q.gte("updated_at", since) : q.gte("created_at", windowStart());
      if (after) q = q.gt("id", after);
      const { data, error } = await q.order("id").limit(CATALOG_PULL_PAGE);
      if (error) throw new Error(error.message);
      return (data ?? []).map(toLocalMovement);
    },
  },
];
