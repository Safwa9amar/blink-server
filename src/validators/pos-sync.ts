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

export const posSyncPullQuery = z.object({
  cursor: iso.optional(),
  table: z.string().regex(/^[a-z_]{1,40}$/).optional().openapi({ description: "With `after`: the next page of this table only" }),
  after: z.string().uuid().optional(),
});

export const PosSyncPullResponse = z
  .object({
    server_now: iso,
    cursor: iso.openapi({ description: "Send back as ?cursor= on the next pull" }),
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
