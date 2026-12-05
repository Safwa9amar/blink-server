// Blink POS offline sync — what a till copies locally. One entry per local table.
//  delta tables   rows changed since the cursor, paged by id, deletes from pos_tombstones
//  replace tables the whole (small) list every time; the till replaces its copy
// The till copy never holds cost fields: the local database is shared by everyone who uses the PC.
import { dateOnly, normalizeSaleUnit, productBarcodes, tillPrice } from "./pos-catalog";
import { CATALOG_PULL_TABLES, costAccess } from "./pos-sync-catalog-pull";
import { sellablePacks } from "./pos-sellable-packs";
import type { PosStaffRole } from "./pos-auth";
import { supabaseAdmin } from "./supabase";

export const PULL_PAGE = 1000;

export interface PullCtx {
  storeId: string;
  since: string | null;
  staffRole: PosStaffRole | null;
  /** Keyset paging: only rows with id > after. */
  after: string | null;
}
export interface PullTable {
  name: string;
  tombstones?: string;
  replace?: boolean;
  /** Only given to who may see costs (owner, manager) and only when asked for by name; never in the normal pull. */
  restricted?: "cost";
  load(ctx: PullCtx): Promise<Record<string, unknown>[]>;
}
export interface PulledTable {
  rows: Record<string, unknown>[];
  deleted: string[];
  /** Pass back as `after` (with `table`) to get the next page; null = done. */
  next: string | null;
  replace: boolean;
}

/** PostgREST returns at most 1000 rows per request, so tombstones are read in pages of this size. */
export const TOMBSTONE_PAGE = 1000;
/** At most this many pages are read; a full last page means there may be more deletes than we can list. */
export const TOMBSTONE_MAX_PAGES = 5;

/** True when the tombstone list may be truncated: the last allowed page came back full. The till then resyncs from scratch. */
export function tombstoneResync(pagesFetched: number, lastPageRows: number): boolean {
  return pagesFetched >= TOMBSTONE_MAX_PAGES && lastPageRows >= TOMBSTONE_PAGE;
}

async function loadTombstones(storeId: string, tables: string[], since: string): Promise<{ rows: { table_name: string; row_id: string }[]; resync: boolean }> {
  const rows: { table_name: string; row_id: string }[] = [];
  for (let page = 0; page < TOMBSTONE_MAX_PAGES; page++) {
    const { data, error } = await supabaseAdmin
      .from("pos_tombstones")
      .select("table_name, row_id")
      .eq("store_id", storeId)
      .in("table_name", tables)
      .gte("deleted_at", since)
      .order("deleted_at")
      .order("id")
      .range(page * TOMBSTONE_PAGE, (page + 1) * TOMBSTONE_PAGE - 1);
    if (error) throw new Error(error.message);
    const got = data ?? [];
    rows.push(...got);
    if (tombstoneResync(page + 1, got.length)) return { rows: [], resync: true };
    if (got.length < TOMBSTONE_PAGE) break;
  }
  return { rows, resync: false };
}

/** The id to continue from when a page came back full. */
export function nextPage(rows: { id?: unknown }[]): string | null {
  return rows.length === PULL_PAGE ? String(rows[rows.length - 1].id) : null;
}

/** A store_products row (with its pos_barcodes) as the till keeps it. NEVER a cost field. */
export function tillProductRow(row: any) {
  const extra = [...(row.barcodes ?? [])].sort((a: any, b: any) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""))).map((b: any) => b.code);
  const photos = (row.photos ?? []) as string[];
  const nnum = (v: unknown) => (v == null ? null : Number(v));
  return {
    id: row.id as string,
    title: row.title as string,
    image: (photos[0] ?? row.image ?? "") as string,
    category: (row.category ?? "") as string,
    barcodes: productBarcodes(row.barcode, extra),
    price: tillPrice(row.pos_price, row.price),
    stock: Number(row.stock ?? 0),
    min_stock: Number(row.min_stock ?? 0),
    sale_unit: normalizeSaleUnit(row.sale_unit) ?? "each",
    updated_at: row.updated_at as string,
    // Stage 3: what the inventory screens edit.
    description: (row.description ?? null) as string | null,
    photos,
    brand: (row.brand ?? "") as string,
    pos_price: nnum(row.pos_price),
    online_price: Number(row.price ?? 0),
    blink_price: nnum(row.blink_price),
    production_date: dateOnly(row.production_date),
    expiry_date: dateOnly(row.expiry_date),
    is_available: (row.is_available ?? true) as boolean,
    review_status: (row.review_status ?? "approved") as string,
    review_note: (row.review_note ?? null) as string | null,
    suggested_price: nnum(row.suggested_price),
    suggestion_status: (row.suggestion_status ?? null) as string | null,
    library_product_id: (row.library_product_id ?? null) as string | null,
    created_at: row.created_at as string,
  };
}

/**
 * A pos_staff row as the till keeps it. `pin_verifier` is the stored PIN hash (scrypt$salt$key, or a legacy
 * sha256 hex): the till checks a PIN against it when the server cannot be reached. Never the owner's PIN
 * (users.pin_hash also authorises payments) and never for an inactive staff member.
 */
export function tillStaffRow(row: any) {
  return {
    id: row.id as string,
    name: row.name as string,
    role: row.role as string,
    is_active: !!row.is_active,
    pin_verifier: row.is_active ? ((row.pin_hash as string | null) ?? null) : null,
    updated_at: row.updated_at as string,
  };
}

const PRODUCT_COLS =
  "id, title, description, brand, image, photos, category, barcode, price, pos_price, blink_price, stock, min_stock, sale_unit, production_date, expiry_date, is_available, review_status, review_note, suggested_price, suggestion_status, library_product_id, created_at, updated_at, barcodes:pos_barcodes(code, created_at)";

export const PULL_TABLES: PullTable[] = [
  {
    name: "staff",
    tombstones: "pos_staff",
    async load({ storeId, since, after }) {
      let q = supabaseAdmin.from("pos_staff").select("id, name, role, is_active, pin_hash, updated_at").eq("store_id", storeId);
      if (since) q = q.gte("updated_at", since);
      if (after) q = q.gt("id", after);
      const { data, error } = await q.order("id").limit(PULL_PAGE);
      if (error) throw new Error(error.message);
      return (data ?? []).map(tillStaffRow);
    },
  },
  {
    name: "settings",
    replace: true,
    async load({ storeId }) {
      const { data, error } = await supabaseAdmin.from("stores").select("id, name, logo, phone, pos_settings").eq("id", storeId).maybeSingle();
      if (error) throw new Error(error.message);
      return data ? [data] : [];
    },
  },
  {
    name: "products",
    tombstones: "store_products",
    async load({ storeId, since, after }) {
      let q = supabaseAdmin.from("store_products").select(PRODUCT_COLS).eq("store_id", storeId);
      // A barcode change bumps its product's updated_at (trigger trg_pos_barcodes_touch_product).
      if (since) q = q.gte("updated_at", since);
      if (after) q = q.gt("id", after);
      const { data, error } = await q.order("id").limit(PULL_PAGE);
      if (error) throw new Error(error.message);
      return (data ?? []).map(tillProductRow);
    },
  },
  {
    name: "customers",
    tombstones: "pos_customers",
    async load({ storeId, since, after }) {
      let q = supabaseAdmin.from("pos_customers").select("id, name, phone, balance, credit_limit, updated_at").eq("store_id", storeId);
      if (since) q = q.gte("updated_at", since);
      if (after) q = q.gt("id", after);
      const { data, error } = await q.order("id").limit(PULL_PAGE);
      if (error) throw new Error(error.message);
      return (data ?? []).map((c) => ({ ...c, balance: Number(c.balance ?? 0), credit_limit: c.credit_limit == null ? null : Number(c.credit_limit) }));
    },
  },
  {
    name: "packs",
    replace: true,
    async load({ storeId, staffRole }) {
      return staffRole === "repair" ? [] : sellablePacks(storeId);
    },
  },
  // Stage 3A: categories, id_aliases and the owner/manager-only cost tables (pos-sync-catalog-pull.ts).
  ...CATALOG_PULL_TABLES,
];

/**
 * One pull. Without `page`: the first page of every table + deletes. With `page`: the next page of one
 * delta table (the till asks while a table's `next` is not null).
 */
export async function pullChanges(ctx: Omit<PullCtx, "after">, page?: { table: string; after: string | null }): Promise<{ tables: Record<string, PulledTable>; resync: boolean }> {
  // The normal pull never carries the restricted tables; they are asked for by name, and only by who may have them.
  const tables = page
    ? PULL_TABLES.filter((t) => t.name === page.table && !t.replace && (!t.restricted || costAccess(ctx.staffRole)))
    : PULL_TABLES.filter((t) => !t.restricted);
  const tracked = page ? [] : tables.filter((t) => t.tombstones).map((t) => t.tombstones as string);
  const [rows, verdict] = await Promise.all([
    Promise.all(tables.map((t) => t.load({ ...ctx, after: page?.after ?? null }))),
    ctx.since && tracked.length ? loadTombstones(ctx.storeId, tracked, ctx.since) : Promise.resolve({ rows: [] as { table_name: string; row_id: string }[], resync: false }),
  ]);
  const out: Record<string, PulledTable> = {};
  tables.forEach((t, i) => {
    if (verdict.resync) {
      out[t.name] = { rows: [], deleted: [], next: null, replace: !!t.replace };
      return;
    }
    out[t.name] = {
      rows: rows[i],
      deleted: verdict.rows.filter((d) => d.table_name === t.tombstones).map((d) => d.row_id),
      next: t.replace ? null : nextPage(rows[i]),
      replace: !!t.replace,
    };
  });
  return { tables: out, resync: verdict.resync };
}
