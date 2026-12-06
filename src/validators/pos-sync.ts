// Blink POS offline sync — request/response schemas (routes/pos/sync, rules in lib/pos-sync.ts).
import { z } from "../openapi";
import { SYNC_MAX_OPS } from "../lib/pos-sync";
import { RESCUE_MAX_OPS } from "../lib/pos-sync-rescue";

const iso = z
  .string()
  .min(10)
  .max(40)
  .refine((v) => !Number.isNaN(Date.parse(v)), "Invalid date")
  .openapi({ example: "2026-12-06T10:00:00.000Z" });
const deviceId = z.string().uuid().openapi({ description: "Generated once on the till and kept in its local database" });

export const PosSyncDevice = z
  .object({ id: z.string().uuid(), code: z.number().int(), name: z.string(), retired: z.boolean() })
  .openapi("PosSyncDevice");

export const PosSyncLimits = z
  .object({ warn_h: z.number(), block_h: z.number() })
  .openapi("PosSyncLimits", { description: "Hours a till may stay offline before the warning / before new records are blocked" });

export const posSyncHeartbeatBody = z
  .object({
    device_id: deviceId,
    pending: z.number().int().min(0).max(1_000_000),
    oldest_pending_at: iso.nullable().optional(),
    app_version: z.string().max(60).optional(),
    closing: z.boolean().optional().openapi({ description: "true from the beacon sent when the POS window closes" }),
    lang: z.string().max(5).optional().openapi({ description: "The POS language (en | fr | ar); the language of the owner's SMS alerts. Anything else is ignored." }),
  })
  .openapi("PosSyncHeartbeatBody");

export const PosSyncHeartbeatResponse = z
  .object({ server_now: iso, limits: PosSyncLimits, device: PosSyncDevice })
  .openapi("PosSyncHeartbeatResponse");

const op = z.object({
  op_id: z.string().uuid(),
  seq: z.number().int().positive(),
  kind: z.string().min(1).max(60).regex(/^[a-zA-Z][a-zA-Z0-9_.]*$/).openapi({
    description:
      'The operation kind, e.g. "sale.create". "api.call" replays an allowlisted POS API write: payload { method: "POST"|"PUT"|"PATCH"|"DELETE", path: "/pos/...", body? }; "{{op:<op_id>:<field>}}" in the path or any body string is replaced by a field of that earlier op\'s stored result.',
  }),
  occurred_at: iso,
  payload: z.unknown().optional(),
  staff_id: z.string().uuid().nullable().optional(),
  attempts: z.number().int().min(0).max(100000).optional().openapi({ description: "How many times the till already sent this operation. From 10 on, a failing operation is recorded as rejected (handler_failed) instead of retried" }),
  needs: z.array(z.string().uuid()).max(100).optional().openapi({ description: "op_ids this operation depends on: if one of them was refused, this one is refused with it (code depends_on_rejected)" }),
});

export const posSyncPushBody = z
  .object({
    device_id: deviceId,
    device_now: iso.openapi({ description: "The till's clock when it sent this; used to correct occurred_at" }),
    ops: z.array(op).min(1).max(SYNC_MAX_OPS),
  })
  .openapi("PosSyncPushBody");

export const PosSyncOpResult = z
  .object({
    op_id: z.string().uuid(),
    status: z.enum(["applied", "review", "rejected", "retry"]).openapi({
      description: "applied/review = recorded; rejected = refused for good; retry = nothing recorded, send again",
    }),
    duplicate: z.boolean().openapi({ description: "The server already had this op_id; the stored answer is returned" }),
    result: z.unknown().optional(),
    error: z.string().optional(),
    code: z.string().optional(),
  })
  .openapi("PosSyncOpResult");

export const PosSyncPushResponse = z.object({ server_now: iso, results: z.array(PosSyncOpResult) }).openapi("PosSyncPushResponse");

export const posSyncRescueBody = z
  .object({
    format: z.literal("blink-pos-rescue"),
    version: z.literal(1),
    file_id: z.string().uuid().openapi({ description: "One per upload run; the slices of one upload share it" }),
    store_id: z.string().uuid().openapi({ description: "The store the file was made for; must be the signed-in store" }),
    device_id: deviceId.openapi({ description: "The till that made the file. Its operations are applied as that till's" }),
    uploader_device_id: z.string().uuid().optional().openapi({ description: "The till the owner is uploading from (audit only)" }),
    clock_skew_ms: z.number().int().min(-30 * 86_400_000).max(30 * 86_400_000).nullable().optional().openapi({
      description: "Blink's clock minus the till's, measured at the till's last heartbeat",
    }),
    ops: z.array(op).min(1).max(RESCUE_MAX_OPS),
  })
  .openapi("PosSyncRescueBody");

export const PosSyncRescueResponse = z
  .object({
    server_now: iso,
    source_device: PosSyncDevice,
    results: z.array(PosSyncOpResult),
    summary: z.object({ applied: z.number().int(), duplicate: z.number().int(), review: z.number().int(), rejected: z.number().int(), retry: z.number().int() }),
  })
  .openapi("PosSyncRescueResponse");

const isoStrict = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/, "Invalid cursor")
  .refine((v) => !Number.isNaN(Date.parse(v)), "Invalid cursor")
  .openapi({ example: "2026-12-06T10:00:00.000Z" });

export const posSyncPullQuery = z.object({
  cursor: isoStrict.optional(),
  table: z.string().regex(/^[a-z_]{1,40}$/).optional().openapi({ description: "Pull this one table only: its next page (with `after`) or its first page (without). Needed for the owner/manager-only cost tables (product_costs, stock_batches, stock_movements)" }),
  after: z.string().uuid().optional(),
});

export const PosSyncPullResponse = z
  .object({
    server_now: iso,
    cursor: iso.openapi({ description: "Send back as ?cursor= on the next pull" }),
    resync: z.boolean().openapi({ description: "true = too many rows were deleted since the cursor to list them: `tables` is empty, the till must clear its local copy and pull again from scratch (no cursor)" }),
    tables: z.record(z.string(), z.object({ rows: z.array(z.record(z.string(), z.unknown())), deleted: z.array(z.string().uuid()), next: z.string().nullable(), replace: z.boolean() })),
  })
  .openapi("PosSyncPullResponse");

export const PosSyncDeviceRow = z
  .object({
    id: z.string().uuid(),
    code: z.number().int(),
    name: z.string(),
    last_seen_at: z.string().nullable(),
    last_sync_at: z.string().nullable(),
    pending_count: z.number().int(),
    oldest_pending_at: z.string().nullable(),
    retired_at: z.string().nullable(),
  })
  .openapi("PosSyncDeviceRow");

export const PosSyncDevicesResponse = z.object({ devices: z.array(PosSyncDeviceRow) }).openapi("PosSyncDevicesResponse");

export const posSyncDeviceBody = z
  .object({ name: z.string().trim().min(1).max(40).optional(), retired: z.boolean().optional() })
  .refine((b) => b.name !== undefined || b.retired !== undefined, "Nothing to change")
  .openapi("PosSyncDeviceBody");

export const PosSyncIssue = z
  .object({
    id: z.string().uuid(),
    kind: z.string().openapi({ description: "price_differs | product_deleted | credit_limit_passed | customer_missing | receipt_renumbered | late_offline | operation_refused" }),
    severity: z.enum(["info", "review", "rejected"]),
    details: z.record(z.string(), z.unknown()),
    created_at: z.string(),
    resolved_at: z.string().nullable(),
    till_name: z.string().nullable(),
    occurred_at: z.string().nullable().openapi({ description: "When the flagged thing happened on the till" }),
    staff_name: z.string().nullable().openapi({ description: "Who did it; null = the owner, or a staff member deleted since" }),
  })
  .openapi("PosSyncIssue");

export const posSyncIssuesQuery = z.object({
  status: z.enum(["open", "resolved"]).default("open"),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const PosSyncIssuesResponse = z.object({ issues: z.array(PosSyncIssue), open_count: z.number().int() }).openapi("PosSyncIssuesResponse");

export const PosSyncKeepMineResponse = z.object({ success: z.boolean() }).openapi("PosSyncKeepMineResponse");
