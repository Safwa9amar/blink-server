// /pos/backup — owner-only backup download + two-step restore. Pure rules: src/lib/pos-backup.ts;
// transactional upsert: SQL function pos_backup_apply (20261130130000_pos_backup.sql).
import { checkPin, pinFailureBody } from "../../../lib/pin";
import {
  BACKUP_MAX_BYTES,
  BackupError,
  buildBackup,
  mapRestoreError,
  POS_BACKUP_TABLES,
  PRODUCT_BACKUP_COLUMNS,
  validateBackup,
  type BackupData,
  type BackupRows,
  type RestoreReport,
} from "../../../lib/pos-backup";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router, z } from "../../../openapi";

const app = router();
const PAGE = 1000;

const STAFF_COLUMNS = "id, store_id, name, role, is_active, created_by, created_at, updated_at";

/** Read every row of a store-scoped table, paginated past PostgREST's max rows. */
async function readAll(table: string, columns: string, storeId: string): Promise<BackupRows> {
  const out: BackupRows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from(table)
      .select(columns)
      .eq("store_id", storeId)
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`backup read failed: ${table}: ${error.message}`);
    const rows = (data ?? []) as unknown as BackupRows;
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

async function exportStore(storeId: string) {
  const { data: store, error } = await supabaseAdmin
    .from("stores")
    .select("id, name, pos_settings, menu_categories")
    .eq("id", storeId)
    .maybeSingle();
  if (error || !store) return null;
  const data: BackupData = {};
  for (const t of POS_BACKUP_TABLES) data[t] = await readAll(t, t === "pos_staff" ? STAFF_COLUMNS : "*", storeId);
  data.store_products = await readAll("store_products", PRODUCT_BACKUP_COLUMNS.join(", "), storeId);
  data.store_settings = [
    { id: store.id, store_id: store.id, pos_settings: store.pos_settings ?? {}, menu_categories: store.menu_categories ?? [] },
  ];
  return buildBackup({ id: store.id as string, name: store.name as string }, data);
}

const BackupDoc = z
  .object({
    format: z.string(),
    version: z.number(),
    store: z.object({ id: z.string(), name: z.string() }),
    exported_at: z.string(),
    counts: z.record(z.string(), z.number()),
    checksum: z.string(),
    data: z.record(z.string(), z.array(z.record(z.string(), z.any()))),
  })
  .openapi("PosBackupDocument");

const TableDiff = z.object({ new: z.number(), changed: z.number(), unchanged: z.number(), skipped: z.number().optional() });
const Report = z
  .object({
    applied: z.boolean(),
    tables: z.record(z.string(), TableDiff),
    warnings: z.array(z.object({ code: z.string(), table: z.string(), count: z.number(), column: z.string().optional() })),
  })
  .openapi("PosBackupReport");

// ─── GET /pos/backup/summary ─────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/summary",
    operationId: "posBackupSummary",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole()] as const, // owner only: no staff role is listed
    responses: {
      200: json(z.object({ counts: z.record(z.string(), z.number()), max_upload_bytes: z.number() }).openapi("PosBackupSummary")),
      401: errorResponses[401],
      403: errorResponses[403],
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const counts: Record<string, number> = {};
    await Promise.all(
      [...POS_BACKUP_TABLES, "store_products"].map(async (t) => {
        const { count } = await supabaseAdmin.from(t).select("id", { count: "exact", head: true }).eq("store_id", storeId);
        counts[t] = count ?? 0;
      })
    );
    return c.json({ counts, max_upload_bytes: BACKUP_MAX_BYTES }, 200);
  }
);

// ─── GET /pos/backup ─────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/",
    operationId: "posBackupExport",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole()] as const, // owner only: no staff role is listed
    responses: { 200: json(BackupDoc), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const doc = await exportStore(getPos(c).storeId);
    if (!doc) return c.json({ error: "Store not found" }, 404);
    return c.json(doc as any, 200);
  }
);

function backupFailure(e: unknown) {
  if (e instanceof BackupError) return { error: e.message, code: e.code };
  throw e;
}
const FileErrors = {
  400: json(ErrorSchema, "invalid_file | unsupported_version | checksum_mismatch | wrong_store | foreign_rows | invalid_rows"),
  401: errorResponses[401],
  403: errorResponses[403],
} as const;

async function runApply(storeId: string, data: BackupData, apply: boolean) {
  const { data: report, error } = await supabaseAdmin.rpc("pos_backup_apply", {
    p_store_id: storeId,
    p_data: data,
    p_apply: apply,
  });
  if (error) return { failure: mapRestoreError(error) };
  return { report: report as unknown as RestoreReport };
}

// ─── POST /pos/backup/restore/preview — dry run, writes nothing ──────
app.openapi(
  createRoute({
    method: "post",
    path: "/restore/preview",
    operationId: "posBackupRestorePreview",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole()] as const, // owner only: no staff role is listed
    request: { body: { ...json(BackupDoc), required: true } },
    responses: { 200: json(Report), 400: FileErrors[400], 401: errorResponses[401], 403: errorResponses[403], 409: errorResponses[409] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    let data: BackupData;
    try {
      data = validateBackup(c.req.valid("json"), storeId).data;
    } catch (e) {
      return c.json(backupFailure(e), 400);
    }
    const r = await runApply(storeId, data, false);
    if (r.failure) {
      const body = { error: r.failure.error, code: r.failure.code };
      return r.failure.status === 409 ? c.json(body, 409) : c.json(body, 400);
    }
    return c.json(r.report as any, 200);
  }
);

// ─── POST /pos/backup/restore — owner PIN + confirm, one transaction ─
app.openapi(
  createRoute({
    method: "post",
    path: "/restore",
    operationId: "posBackupRestore",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole()] as const, // owner only: no staff role is listed
    request: {
      body: {
        ...json(z.object({ backup: BackupDoc, pin: z.string().regex(/^\d{4,6}$/), confirm: z.literal(true) }).openapi("PosBackupRestoreBody")),
        required: true,
      },
    },
    responses: {
      200: json(Report),
      400: FileErrors[400],
      401: errorResponses[401],
      403: json(ErrorSchema, "Wrong PIN (Invalid PIN) or code pin_locked (retry_after)"),
      409: errorResponses[409],
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const body = c.req.valid("json");
    let data: BackupData;
    try {
      data = validateBackup(body.backup, storeId).data;
    } catch (e) {
      return c.json(backupFailure(e), 400);
    }
    // The Blink account PIN of the owner (same check as /pos/staff/lock), with its own lockout.
    const pin = await checkPin(c.get("user"), body.pin);
    if (!pin.ok) {
      const f = pinFailureBody(pin);
      return f.status === 403 ? c.json(f.body, 403) : c.json(f.body, 400);
    }
    const r = await runApply(storeId, data, true);
    if (r.failure) {
      const body = { error: r.failure.error, code: r.failure.code };
      return r.failure.status === 409 ? c.json(body, 409) : c.json(body, 400);
    }
    return c.json(r.report as any, 200);
  }
);

export default app;
