// Blink POS offline sync — what a till copies locally. One entry per local table.
//  delta tables   rows changed since the cursor, paged by id, deletes from pos_tombstones
//  replace tables the whole (small) list every time; the till replaces its copy
// The till copy never holds cost fields: the local database is shared by everyone who uses the PC.
import { dateOnly, normalizeSaleUnit, splitProductBarcodes, tillPrice } from "./pos-catalog";
import { CATALOG_PULL_TABLES, costAccess } from "./pos-sync-catalog-pull";
import { SUPPLIER_PULL_TABLES } from "./pos-sync-supplier-pull";
import { sellablePacks } from "./pos-sellable-packs";
import type { PosStaffRole } from "./pos-auth";
import { canSellAs, cleanTitle, isMissingColumn, storedPermissions, type Permissions } from "./pos-permissions";
import { resolveNames } from "../routes/pos/customers/shared";
import { toSaleReturns } from "../routes/pos/sales/shared";
import { isMissingReturnsSchema } from "./pos-sale-returns-db";
import { INVOICE_COLUMNS, tillInvoiceRow } from "./pos-sync-invoices";
import { supabaseAdmin } from "./supabase";

export const PULL_PAGE = 1000;

export interface PullCtx {
  storeId: string;
  since: string | null;
  staffRole: PosStaffRole | null;
  /** The pulling staff member's overrides (lib/pos-permissions.ts); absent = the role's defaults. */
  staffPermissions?: Permissions | null;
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
  const codes = splitProductBarcodes(row.barcode, row.barcodes);
  const photos = (row.photos ?? []) as string[];
  const nnum = (v: unknown) => (v == null ? null : Number(v));
  return {
    id: row.id as string,
    title: row.title as string,
    image: (photos[0] ?? row.image ?? "") as string,
    category: (row.category ?? "") as string,
    barcodes: codes.barcodes,
    pack_barcodes: codes.pack_barcodes,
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
    pack_qty: nnum(row.pack_qty),
    pack_price: nnum(row.pack_price),
    price_2: nnum(row.price_2),
    price_3: nnum(row.price_3),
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
    // The lock screen applies the unlocked member's permissions offline, so every row carries its own stored overrides.
    title: cleanTitle(row.title),
    permissions: storedPermissions(row.permissions),
    is_active: !!row.is_active,
    pin_verifier: row.is_active ? ((row.pin_hash as string | null) ?? null) : null,
    updated_at: row.updated_at as string,
  };
}

/**
 * The pulled `settings` row: the store row + `owner_pin_verifier`, the hash of the owner's TILL PIN (pos_owner_pins), never the
 * Blink account PIN (it also protects the wallet). null = no till PIN set (or the table is not there yet).
 */
export function tillSettingsRow<T extends object>(store: T, ownerPinHash: string | null | undefined) {
  return { ...store, owner_pin_verifier: ownerPinHash || null };
}

/** True when pos_owner_pins does not exist yet (20261216130000_pos_owner_till_pin.sql not applied). */
export const isMissingOwnerPinTable = (err: { code?: string | null; message?: string | null } | null | undefined): boolean =>
  !!err && (err.code === "42P01" || err.code === "PGRST205" || /pos_owner_pins/i.test(err.message ?? ""));

async function ownerPinVerifier(storeId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin.from("pos_owner_pins").select("pin_hash").eq("store_id", storeId).maybeSingle();
  if (error) {
    if (isMissingOwnerPinTable(error)) return null;
    throw new Error(error.message);
  }
  return (data?.pin_hash as string | undefined) ?? null;
}

const num = (v: unknown) => Number(v ?? 0);

/** Other customer sales are kept on the till for this long; credit sales are kept whatever their age (the statement needs them). */
export const CUSTOMER_SALES_WINDOW_DAYS = 90;
const windowStart = () => new Date(Date.now() - CUSTOMER_SALES_WINDOW_DAYS * 86_400_000);

type Namer = (staffId: string | null, userId: string | null) => string | null;

/** A pos_payments row as the customer detail page shows it (who took the money, by name). */
export function tillPaymentRow(p: any, nameOf: Namer) {
  return {
    id: p.id as string,
    customer_id: p.customer_id as string,
    amount: num(p.amount),
    payment_date: p.payment_date as string,
    notes: (p.notes ?? null) as string | null,
    kind: p.kind as "payment" | "write_off",
    voided_at: (p.voided_at ?? null) as string | null,
    void_reason: (p.void_reason ?? null) as string | null,
    recorded_by: nameOf(p.staff_id ?? null, p.actor_user_id ?? null),
    voided_by: p.voided_at ? nameOf(p.voided_by_staff_id ?? null, p.voided_by_user_id ?? null) : null,
    updated_at: p.updated_at as string,
  };
}

/** A sale of a customer. Lines only for sales inside the window; older credit sales carry the amounts only. Never a cost. */
export function tillCustomerSaleRow(s: any, start: Date) {
  const inWindow = Date.parse(s.sale_date) >= start.getTime();
  return {
    id: s.id as string,
    customer_id: s.customer_id as string,
    receipt_no: s.receipt_no as string,
    sale_date: s.sale_date as string,
    payment_type: s.payment_type as "cash" | "card" | "credit",
    total_amount: num(s.total_amount),
    discount: num(s.discount),
    amount_paid: num(s.amount_paid),
    due_date: (s.due_date ?? null) as string | null,
    cancelled_at: (s.cancelled_at ?? null) as string | null,
    cancelled_by_name: (s.cancelled_by_name ?? null) as string | null,
    cancel_reason: (s.cancel_reason ?? null) as string | null,
    cancel_note: (s.cancel_note ?? null) as string | null,
    refund_cash: num(s.refund_cash),
    refund_credit: num(s.refund_credit),
    // Partial returns (20261213130000): 0 / [] until the migration is applied.
    returned_amount: num(s.returned_amount),
    returns: toSaleReturns(s.pos_sale_returns),
    updated_at: s.updated_at as string,
    items: inWindow
      ? ((s.pos_sale_items ?? []) as any[]).map((i) => ({ id: i.id as string, product_title: i.product_title as string, unit: (i.store_products?.sale_unit ?? "each") as string, quantity: num(i.quantity), returned_quantity: num(i.returned_quantity), price: num(i.price), discount: num(i.discount) }))
      : [],
  };
}

/** The part of a repair job the customer page and the debts aging need (never the device passcode or IMEI). */
export function tillRepairRow(r: any) {
  return {
    id: r.id as string,
    customer_id: r.customer_id as string,
    ticket_number: Number(r.ticket_number),
    device_model: r.device_model as string,
    status: r.status as string,
    final_cost: r.final_cost == null ? null : num(r.final_cost),
    credit_amount: num(r.credit_amount),
    collected_at: (r.collected_at ?? null) as string | null,
    due_date: (r.due_date ?? null) as string | null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
  };
}

/** One delta table: rows of `table` changed since the cursor, paged by id, deletes from pos_tombstones. */
function deltaTable(spec: {
  name: string;
  table: string;
  columns: string;
  /** Columns to retry with when `columns` fails because a migration is not applied yet (new fields then read as 0 / empty). */
  fallbackColumns?: string;
  /** `false`: deletes of this table are not tracked (its rows are never deleted). */
  tombstones?: false;
  filter?: (q: any) => any;
  map?: (rows: any[]) => Record<string, unknown>[] | Promise<Record<string, unknown>[]>;
}): PullTable {
  return {
    name: spec.name,
    ...(spec.tombstones === false ? {} : { tombstones: spec.table }),
    async load({ storeId, since, after }) {
      const run = (columns: string) => {
        let q: any = supabaseAdmin.from(spec.table).select(columns).eq("store_id", storeId);
        if (spec.filter) q = spec.filter(q);
        if (since) q = q.gte("updated_at", since);
        if (after) q = q.gt("id", after);
        return q.order("id").limit(PULL_PAGE);
      };
      let { data, error } = await run(spec.columns);
      if (error && spec.fallbackColumns && isMissingReturnsSchema(error)) ({ data, error } = await run(spec.fallbackColumns));
      if (error) throw new Error(error.message);
      const rows = data ?? [];
      return spec.map ? spec.map(rows) : rows;
    },
  };
}

const PRODUCT_COLS =
  "id, title, description, brand, image, photos, category, barcode, price, pos_price, pack_qty, pack_price, price_2, price_3, blink_price, stock, min_stock, sale_unit, production_date, expiry_date, is_available, review_status, review_note, suggested_price, suggestion_status, library_product_id, created_at, updated_at, barcodes:pos_barcodes(code, created_at, is_pack)";

export const PULL_TABLES: PullTable[] = [
  {
    name: "staff",
    tombstones: "pos_staff",
    async load({ storeId, since, after }) {
      const read = async (cols: string) => {
        let q = supabaseAdmin.from("pos_staff").select(cols).eq("store_id", storeId);
        if (since) q = q.gte("updated_at", since);
        if (after) q = q.gt("id", after);
        return q.order("id").limit(PULL_PAGE);
      };
      let res = await read("id, name, role, is_active, pin_hash, updated_at, title, permissions");
      // Before 20261214120000_pos_staff_permissions.sql: no overrides, no titles.
      if (isMissingColumn(res.error)) res = await read("id, name, role, is_active, pin_hash, updated_at");
      if (res.error) throw new Error(res.error.message);
      return ((res.data ?? []) as any[]).map(tillStaffRow);
    },
  },
  {
    name: "settings",
    replace: true,
    async load({ storeId }) {
      const { data, error } = await supabaseAdmin.from("stores").select("id, name, logo, phone, pos_settings").eq("id", storeId).maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) return [];
      return [tillSettingsRow(data, await ownerPinVerifier(storeId))];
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
      let q = supabaseAdmin
        .from("pos_customers")
        .select("id, name, phone, email, address, nif, nis, rc, ai, balance, credit_limit, last_reminded_at, blink_user_id, created_at, updated_at")
        .eq("store_id", storeId);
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
    async load({ storeId, staffRole, staffPermissions }) {
      return staffRole !== null && !canSellAs(staffRole, staffPermissions) ? [] : sellablePacks(storeId);
    },
  },
  deltaTable({
    name: "customerPayments",
    table: "pos_payments",
    columns: "id, customer_id, amount, payment_date, notes, kind, voided_at, void_reason, staff_id, actor_user_id, voided_by_staff_id, voided_by_user_id, updated_at",
    async map(rows) {
      const nameOf = await resolveNames(rows.flatMap((r) => [r.staff_id, r.voided_by_staff_id]), rows.flatMap((r) => [r.actor_user_id, r.voided_by_user_id]));
      return rows.map((r) => tillPaymentRow(r, nameOf));
    },
  }),
  deltaTable({
    name: "customerSales",
    table: "pos_sales",
    tombstones: false,
    // A sale changed by a partial return is picked up like any change: pos_return_sale_items bumps pos_sales.updated_at.
    columns:
      "id, customer_id, receipt_no, sale_date, payment_type, total_amount, discount, amount_paid, due_date, cancelled_at, cancelled_by_name, cancel_reason, cancel_note, refund_cash, refund_credit, returned_amount, updated_at, pos_sale_items(id, product_title, quantity, returned_quantity, price, discount, store_products(sale_unit)), pos_sale_returns(id, created_at, staff_name, reason, note, restock, lines, amount, refund_cash, refund_credit)",
    fallbackColumns:
      "id, customer_id, receipt_no, sale_date, payment_type, total_amount, discount, amount_paid, due_date, cancelled_at, cancelled_by_name, cancel_reason, cancel_note, refund_cash, refund_credit, updated_at, pos_sale_items(id, product_title, quantity, price, discount, store_products(sale_unit))",
    filter: (q) => q.not("customer_id", "is", null).or(`payment_type.eq.credit,sale_date.gte."${windowStart().toISOString()}"`),
    map: (rows) => {
      const start = windowStart();
      return rows.map((s) => tillCustomerSaleRow(s, start));
    },
  }),
  // Legal invoices: all of the store's, no time window. Invoices are never deleted, so no tombstones.
  // Before 20261217120000_pos_invoices.sql is applied the table is not there: an empty list, not a failed pull.
  (() => {
    const inner = deltaTable({ name: "invoices", table: "pos_invoices", tombstones: false, columns: INVOICE_COLUMNS, map: (rows) => rows.map(tillInvoiceRow) });
    return { ...inner, load: (ctx: PullCtx) => inner.load(ctx).catch((e) => (isMissingReturnsSchema({ message: e instanceof Error ? e.message : "" }) ? [] : Promise.reject(e))) } as PullTable;
  })(),
  deltaTable({
    name: "customerRepairs",
    table: "pos_repair_jobs",
    columns: "id, customer_id, ticket_number, device_model, status, final_cost, credit_amount, collected_at, due_date, created_at, updated_at",
    filter: (q) => q.not("customer_id", "is", null),
    map: (rows) => rows.map(tillRepairRow),
  }),
  deltaTable({
    name: "expenses",
    table: "pos_expenses",
    columns: "id, category_id, description, amount, expense_date, person_name, staff_id, created_at, updated_at",
    map: (rows) => rows.map((r) => ({ ...r, amount: num(r.amount) })),
  }),
  deltaTable({ name: "expenseCategories", table: "pos_expense_categories", columns: "id, name, created_at, updated_at" }),
  deltaTable({
    name: "income",
    table: "pos_capital_entries",
    columns: "id, category_id:income_category_id, details, amount, entry_date, person_name, staff_id, created_at, updated_at",
    map: (rows) => rows.map((r) => ({ ...r, amount: num(r.amount) })),
  }),
  deltaTable({ name: "incomeCategories", table: "pos_income_categories", columns: "id, name, created_at, updated_at" }),
  {
    // What the shop owes its suppliers, for the debts page. One jsonb value (pos_debt_suppliers), so the 1000-row cap does not apply.
    // Stage 3 replaces it with the full supplier tables.
    name: "debtSuppliers",
    replace: true,
    async load({ storeId }) {
      const { data, error } = await supabaseAdmin.rpc("pos_debt_suppliers", { p_store_id: storeId });
      if (error) throw new Error(error.message);
      return ((data ?? []) as Record<string, unknown>[]).map((s) => ({ ...s, balance: num(s.balance) }));
    },
  },
  // Stage 3A: categories, id_aliases and the owner/manager-only cost tables (pos-sync-catalog-pull.ts).
  ...CATALOG_PULL_TABLES,
  // Stage 3B: suppliers, payments, credits, purchase orders, direct purchases (pos-sync-supplier-pull.ts).
  ...SUPPLIER_PULL_TABLES,
];

/**
 * One pull. Without `page`: the first page of every table + deletes. With `page`: the next page of one
 * delta table (the till asks while a table's `next` is not null).
 */
export async function pullChanges(ctx: Omit<PullCtx, "after">, page?: { table: string; after: string | null }): Promise<{ tables: Record<string, PulledTable>; resync: boolean }> {
  // The normal pull never carries the restricted tables; they are asked for by name, and only by who may have them.
  const tables = page
    ? PULL_TABLES.filter((t) => t.name === page.table && !t.replace && (!t.restricted || costAccess(ctx.staffRole, ctx.staffPermissions)))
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
