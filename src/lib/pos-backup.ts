// Blink POS backup & restore — the pure parts (manifest, checksum, validation, diff summary).
// DB access lives in routes/pos/backup; the transactional restore is the SQL function
// pos_backup_apply (supabase/migrations/20261130130000_pos_backup.sql).
import { createHash } from "node:crypto";

export const BACKUP_FORMAT = "blink-pos-backup";
export const BACKUP_VERSION = 1;
/** Upper bound on an uploaded backup (bytes); mirrored in the POS UI. */
export const BACKUP_MAX_BYTES = 25 * 1024 * 1024;

/** pos_* tables in FK order (parents before children) — also the order of the restore. */
export const POS_BACKUP_TABLES = [
  "pos_staff",
  "pos_expense_categories",
  "pos_income_categories",
  "pos_customers",
  "pos_suppliers",
  "pos_barcodes",
  "pos_payments",
  "pos_sales",
  "pos_sale_items",
  "pos_supplier_payments",
  "pos_supplier_credits",
  "pos_purchase_orders",
  "pos_purchase_order_items",
  "pos_direct_purchases",
  "pos_direct_purchase_items",
  "pos_purchase_price_history",
  "pos_part_purchases",
  "pos_part_purchase_items",
  "pos_receipt_images",
  "pos_repair_jobs",
  "pos_repair_status_events",
  "pos_repair_parts",
  "pos_repair_payments",
  "pos_expenses",
  "pos_capital_entries",
  "pos_reports",
] as const;
export type PosBackupTable = (typeof POS_BACKUP_TABLES)[number];

/** Non-table sections: the POS-edited catalog fields and the store's POS/menu settings. */
export const BACKUP_EXTRA_SECTIONS = ["store_products", "store_settings"] as const;
export const BACKUP_SECTIONS: readonly string[] = [...POS_BACKUP_TABLES, ...BACKUP_EXTRA_SECTIONS];

/** In-scope parents of each table (FK -> table). Used to assert the ordering. */
export const TABLE_PARENTS: Record<PosBackupTable, readonly PosBackupTable[]> = {
  pos_staff: [],
  pos_expense_categories: [],
  pos_income_categories: [],
  pos_customers: [],
  pos_suppliers: [],
  pos_barcodes: [],
  pos_payments: ["pos_customers", "pos_staff"],
  pos_sales: ["pos_customers", "pos_staff"],
  pos_sale_items: ["pos_sales"],
  pos_supplier_payments: ["pos_suppliers", "pos_staff"],
  pos_supplier_credits: ["pos_suppliers", "pos_staff"],
  pos_purchase_orders: ["pos_suppliers", "pos_staff"],
  pos_purchase_order_items: ["pos_purchase_orders"],
  pos_direct_purchases: ["pos_staff"],
  pos_direct_purchase_items: ["pos_direct_purchases"],
  pos_purchase_price_history: ["pos_purchase_order_items", "pos_direct_purchase_items"],
  pos_part_purchases: ["pos_suppliers", "pos_staff"],
  pos_part_purchase_items: ["pos_part_purchases"],
  pos_receipt_images: ["pos_part_purchases"],
  pos_repair_jobs: ["pos_customers", "pos_staff"],
  pos_repair_status_events: ["pos_repair_jobs", "pos_staff"],
  pos_repair_parts: ["pos_repair_jobs", "pos_part_purchase_items"],
  pos_repair_payments: ["pos_repair_jobs", "pos_staff"],
  pos_expenses: ["pos_expense_categories", "pos_staff"],
  pos_capital_entries: ["pos_income_categories", "pos_staff"],
  pos_reports: ["pos_staff"],
};

/** Columns that must never leave the server (PIN material + lockout state). */
export const STAFF_SECRET_COLUMNS = ["pin_hash", "pin_failed_attempts", "pin_locked_until"] as const;

/** Fields of store_products a backup carries (and a restore may write). */
export const PRODUCT_BACKUP_COLUMNS = [
  "id",
  "store_id",
  "title",
  "barcode",
  "pos_price",
  "pack_qty",
  "pack_price",
  "price_2",
  "price_3",
  "cost_price",
  "stock",
  "min_stock",
  "sale_unit",
  "production_date",
  "expiry_date",
  "menu_category",
  "category",
  "brand",
  "image",
] as const;

export type BackupRows = Record<string, unknown>[];
export type BackupData = Record<string, BackupRows>;

export interface BackupDocument {
  format: typeof BACKUP_FORMAT;
  version: number;
  store: { id: string; name: string };
  exported_at: string;
  counts: Record<string, number>;
  checksum: string;
  data: BackupData;
}

// ─── Checksum ────────────────────────────────────────────────────────
/** JSON with sorted object keys, so the checksum survives any re-serialisation. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
export const checksumOf = (data: unknown) => createHash("sha256").update(canonicalJson(data)).digest("hex");

export const countRows = (data: BackupData): Record<string, number> =>
  Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0]));

/** Drop PIN material from a staff row (defence in depth: the export never selects it either). */
export function stripStaffSecrets<T extends Record<string, unknown>>(row: T): T {
  const out = { ...row };
  for (const c of STAFF_SECRET_COLUMNS) delete out[c];
  return out;
}

export function buildBackup(
  store: { id: string; name: string },
  data: BackupData,
  now: Date = new Date()
): BackupDocument {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    store: { id: store.id, name: store.name },
    exported_at: now.toISOString(),
    counts: countRows(data),
    checksum: checksumOf(data),
    data,
  };
}

// ─── Validation ──────────────────────────────────────────────────────
export type BackupErrorCode =
  | "invalid_file"
  | "unsupported_version"
  | "checksum_mismatch"
  | "wrong_store"
  | "foreign_rows"
  | "invalid_rows";

export class BackupError extends Error {
  constructor(
    readonly code: BackupErrorCode,
    message: string,
    readonly detail?: string
  ) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Check an uploaded document against the session store. Returns the sanitized data
 * (staff secrets removed, only known sections). Throws BackupError.
 */
export function validateBackup(doc: unknown, sessionStoreId: string): { data: BackupData; doc: BackupDocument } {
  if (!isObject(doc) || doc.format !== BACKUP_FORMAT) {
    throw new BackupError("invalid_file", "This is not a Blink POS backup file");
  }
  if (doc.version !== BACKUP_VERSION) {
    throw new BackupError("unsupported_version", `Unsupported backup version ${String(doc.version)}`);
  }
  if (!isObject(doc.data) || !isObject(doc.store) || typeof doc.checksum !== "string") {
    throw new BackupError("invalid_file", "The backup file is incomplete");
  }
  if (checksumOf(doc.data) !== doc.checksum) {
    throw new BackupError("checksum_mismatch", "The backup file is damaged or was edited (checksum mismatch)");
  }
  if (doc.store.id !== sessionStoreId) {
    throw new BackupError("wrong_store", "This backup belongs to a different store");
  }
  const data: BackupData = {};
  for (const [section, rows] of Object.entries(doc.data)) {
    if (!BACKUP_SECTIONS.includes(section)) {
      throw new BackupError("invalid_rows", `Unknown section "${section}"`, section);
    }
    if (!Array.isArray(rows)) throw new BackupError("invalid_rows", `Section "${section}" is not a list`, section);
    const clean: BackupRows = [];
    for (const row of rows) {
      if (!isObject(row) || typeof row.id !== "string" || !UUID.test(row.id)) {
        throw new BackupError("invalid_rows", `A row in "${section}" has no valid id`, section);
      }
      if (row.store_id !== sessionStoreId) {
        throw new BackupError("foreign_rows", `A row in "${section}" belongs to another store`, section);
      }
      clean.push(section === "pos_staff" ? stripStaffSecrets(row) : row);
    }
    if (section === "store_settings") {
      const s = clean[0];
      if (clean.length > 1 || (s && (!isObject(s.pos_settings) || !Array.isArray(s.menu_categories)))) {
        throw new BackupError("invalid_rows", "Invalid store settings", section);
      }
    }
    if (new Set(clean.map((r) => r.id)).size !== clean.length) {
      throw new BackupError("invalid_rows", `Duplicate ids in "${section}"`, section);
    }
    data[section] = clean;
  }
  return { data, doc: doc as unknown as BackupDocument };
}

// ─── Diff report (output of pos_backup_apply) ────────────────────────
export interface TableDiff {
  new: number;
  changed: number;
  unchanged: number;
  skipped?: number;
}
export interface RestoreWarning {
  code: "products_missing" | "rows_skipped" | "refs_cleared" | "staff_need_pin";
  table: string;
  count: number;
  column?: string;
}
export interface RestoreReport {
  applied: boolean;
  tables: Record<string, TableDiff>;
  warnings: RestoreWarning[];
}

export const totalChanges = (tables: Record<string, TableDiff>) =>
  Object.values(tables).reduce((n, t) => n + t.new + t.changed, 0);

/** Map a Postgres/PostgREST error from pos_backup_apply to an HTTP-ish failure. */
export function mapRestoreError(err: { code?: string; message?: string }): { status: 400 | 409; code: string; error: string } {
  const msg = err.message ?? "";
  const m = /^(foreign_store|duplicate_id|invalid):(.+)$/.exec(msg);
  if (m) {
    return m[1] === "foreign_store"
      ? { status: 400, code: "foreign_rows", error: `A row in "${m[2]}" belongs to another store` }
      : { status: 400, code: "invalid_rows", error: `Invalid data in "${m[2]}"` };
  }
  if (err.code === "23505") {
    return { status: 409, code: "conflict", error: "A restored row clashes with existing data (e.g. a customer with the same email). Nothing was changed." };
  }
  if (err.code === "23503") {
    return { status: 409, code: "conflict", error: "A restored row points to data that no longer exists. Nothing was changed." };
  }
  return { status: 400, code: "restore_failed", error: "The backup could not be restored. Nothing was changed." };
}
