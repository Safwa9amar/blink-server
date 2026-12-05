// Blink POS offline sync — request/response schemas (routes/pos/sync, rules in lib/pos-sync.ts).
import { z } from "../openapi";
import { SYNC_MAX_OPS } from "../lib/pos-sync";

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
  })
  .openapi("PosSyncHeartbeatBody");

export const PosSyncHeartbeatResponse = z
  .object({ server_now: iso, limits: PosSyncLimits, device: PosSyncDevice })
  .openapi("PosSyncHeartbeatResponse");

const op = z.object({
  op_id: z.string().uuid(),
  seq: z.number().int().positive(),
  kind: z.string().min(1).max(60).regex(/^[a-z][a-z0-9_.]*$/),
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
