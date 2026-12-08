// Blink POS offline sync — database side of runOps (pos_sync_ops) and till registration (pos_devices).
import type { PosStaffRole } from "./pos-auth";
import { isMissingColumn, storedPermissions, type Permissions } from "./pos-permissions";
import { PROCESSING_STALE_MS, type ClaimResult, type KnownOp, type OpOutcome, type SyncOp } from "./pos-sync";
import { supabaseAdmin } from "./supabase";

export interface PosDevice {
  id: string;
  code: number;
  name: string;
  retired: boolean;
}

export type RegisterResult = { ok: true; device: PosDevice } | { ok: false; reason: "store_mismatch" | "failed" };

/** Known till -> itself; new till -> registered with the store's next code. */
export async function registerDevice(storeId: string, deviceId: string, userAgent: string | null, appVersion: string | null): Promise<RegisterResult> {
  const { data, error } = await supabaseAdmin.rpc("pos_device_register", {
    p_store_id: storeId,
    p_device_id: deviceId,
    p_user_agent: userAgent,
    p_app_version: appVersion,
  });
  if (error || !data) {
    console.error("[pos sync] register device", error?.message);
    return { ok: false, reason: error?.message?.includes("device_store_mismatch") ? "store_mismatch" : "failed" };
  }
  return { ok: true, device: data as PosDevice };
}

export function opStore(storeId: string, deviceId: string, actorUserId: string, rescuedByDeviceId: string | null = null) {
  return {
    async claim(op: SyncOp, occurredAt: string, staffId: string | null): Promise<ClaimResult> {
      const ins = await supabaseAdmin.from("pos_sync_ops").insert({
        op_id: op.op_id,
        store_id: storeId,
        device_id: deviceId,
        seq: op.seq,
        kind: op.kind,
        occurred_at: occurredAt,
        status: "processing",
        staff_id: staffId,
        actor_user_id: actorUserId,
        rescued_by_device_id: rescuedByDeviceId,
      });
      if (!ins.error) return { state: "new" };
      if (ins.error.code !== "23505") throw new Error(ins.error.message);

      const { data, error } = await supabaseAdmin
        .from("pos_sync_ops")
        .select("store_id, status, result, received_at")
        .eq("op_id", op.op_id)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) return { state: "busy" }; // released by the competing request meanwhile
      if (data.store_id !== storeId) {
        return { state: "done", outcome: { status: "rejected", code: "op_id_conflict", error: "This record id is already used." } };
      }
      if (data.status !== "processing") {
        return { state: "done", outcome: { ...((data.result as OpOutcome | null) ?? {}), status: data.status } as OpOutcome };
      }
      if (Date.now() - Date.parse(data.received_at) < PROCESSING_STALE_MS) return { state: "busy" };
      // Abandoned by a crashed request: take it over (only one taker wins the update).
      const take = await supabaseAdmin
        .from("pos_sync_ops")
        .update({ received_at: new Date().toISOString() })
        .eq("op_id", op.op_id)
        .eq("status", "processing")
        .eq("received_at", data.received_at)
        .select("op_id");
      return take.data?.length ? { state: "new" } : { state: "busy" };
    },

    async finish(op: SyncOp, outcome: OpOutcome): Promise<void> {
      const { issues, ...stored } = outcome;
      // Review items first and idempotently (unique on op_id + kind), THEN mark the op done: if this throws,
      // the op stays "processing", the till retries, and the flags are never lost.
      if (issues?.length) {
        const ins = await supabaseAdmin
          .from("pos_sync_issues")
          .upsert(
            issues.map((i) => ({ store_id: storeId, device_id: deviceId, op_id: op.op_id, kind: i.kind, severity: i.severity, details: i.details })),
            { onConflict: "op_id,kind", ignoreDuplicates: true }
          );
        if (ins.error) throw new Error(`issues: ${ins.error.message}`);
      }
      const { error } = await supabaseAdmin.from("pos_sync_ops").update({ status: outcome.status, result: stored }).eq("op_id", op.op_id);
      if (error) throw new Error(error.message);
    },

    async release(op: SyncOp): Promise<void> {
      await supabaseAdmin.from("pos_sync_ops").delete().eq("op_id", op.op_id).eq("status", "processing");
    },

    async statusOf(opIds: string[]): Promise<Record<string, KnownOp>> {
      const { data, error } = await supabaseAdmin.from("pos_sync_ops").select("op_id, kind, status, result").eq("store_id", storeId).in("op_id", opIds);
      if (error) throw new Error(error.message);
      const out: Record<string, KnownOp> = {};
      for (const r of data ?? []) {
        const res = (r.result ?? {}) as { code?: string; error?: string; result?: { group?: string } | null };
        out[r.op_id as string] = { status: r.status as KnownOp["status"], kind: r.kind as string, code: res.code, error: res.error, group: res.result?.group };
      }
      return out;
    },
  };
}

export type StaffLookup = (staffId: string) => Promise<{ id: string; role: PosStaffRole; permissions?: Permissions | null } | null>;

/**
 * Who made an operation. Staff are looked up once per request.
 * The server trusts the till's per-operation author by design: an owner's or manager's offline operation is
 * legitimately pushed later under a cashier's token, so `staff_id` (not the token) says who did it.
 *   absent  -> the session's staff member    null -> the owner
 *   (rescue upload only) absent -> { null, cashier }: never the uploading manager
 *   unknown (deleted, or of another store) -> NOT the owner: lowest selling role, so the sale is still recorded
 *   on the owner's books but owner/manager-only operations (sale.cancel) are refused.
 */
export function staffResolver(storeId: string, session: { id: string; role: PosStaffRole; permissions?: Permissions | null } | null, lookup?: StaffLookup, opts: { rescue?: boolean } = {}) {
  const find: StaffLookup =
    lookup ??
    (async (id) => {
      // The author's CURRENT overrides (read at replay time). Before 20261214120000_pos_staff_permissions.sql: no overrides.
      let res: { data: any; error: any } = await supabaseAdmin.from("pos_staff").select("id, role, permissions").eq("id", id).eq("store_id", storeId).maybeSingle();
      if (isMissingColumn(res.error)) res = await supabaseAdmin.from("pos_staff").select("id, role").eq("id", id).eq("store_id", storeId).maybeSingle();
      if (res.error) throw new Error(res.error.message);
      const data = res.data;
      return data ? { id: data.id as string, role: data.role as PosStaffRole, permissions: storedPermissions(data.permissions) } : null;
    });
  const cache = new Map<string, { staffId: string | null; staffRole: PosStaffRole | null; staffPermissions?: Permissions | null }>();
  return async (staffId: string | null | undefined) => {
    // A rescue file is uploaded by someone else: an operation that names nobody must not become the uploader's own.
    if (staffId === undefined && opts.rescue) return { staffId: null, staffRole: "cashier" as PosStaffRole };
    if (staffId === undefined) return { staffId: session?.id ?? null, staffRole: session?.role ?? null, ...(session?.permissions ? { staffPermissions: session.permissions } : {}) };
    if (staffId === null) return { staffId: null, staffRole: null };
    const hit = cache.get(staffId);
    if (hit) return hit;
    const row = await find(staffId);
    const who = row ? { staffId: row.id, staffRole: row.role, ...(row.permissions ? { staffPermissions: row.permissions } : {}) } : { staffId: null, staffRole: "cashier" as PosStaffRole };
    cache.set(staffId, who);
    return who;
  };
}
