// Blink POS offline sync — database side of runOps (pos_sync_ops) and till registration (pos_devices).
import type { PosStaffRole } from "./pos-auth";
import { PROCESSING_STALE_MS, type ClaimResult, type OpOutcome, type SyncOp } from "./pos-sync";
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

export function opStore(storeId: string, deviceId: string, actorUserId: string) {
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
      const { error } = await supabaseAdmin.from("pos_sync_ops").update({ status: outcome.status, result: stored }).eq("op_id", op.op_id);
      if (error) throw new Error(error.message);
      if (issues?.length) {
        const ins = await supabaseAdmin
          .from("pos_sync_issues")
          .insert(issues.map((i) => ({ store_id: storeId, device_id: deviceId, op_id: op.op_id, kind: i.kind, severity: i.severity, details: i.details })));
        if (ins.error) console.error("[pos sync] issues", ins.error.message);
      }
    },

    async release(op: SyncOp): Promise<void> {
      await supabaseAdmin.from("pos_sync_ops").delete().eq("op_id", op.op_id).eq("status", "processing");
    },
  };
}

/** Who made an operation. Staff are looked up once per request; a deleted staff member becomes null (the owner's books). */
export function staffResolver(storeId: string, session: { id: string; role: PosStaffRole } | null) {
  const cache = new Map<string, { staffId: string | null; staffRole: PosStaffRole | null }>();
  return async (staffId: string | null | undefined) => {
    if (staffId === undefined) return { staffId: session?.id ?? null, staffRole: session?.role ?? null };
    if (staffId === null) return { staffId: null, staffRole: null };
    const hit = cache.get(staffId);
    if (hit) return hit;
    const { data, error } = await supabaseAdmin.from("pos_staff").select("id, role").eq("id", staffId).eq("store_id", storeId).maybeSingle();
    if (error) throw new Error(error.message);
    const who = data ? { staffId: data.id as string, staffRole: data.role as PosStaffRole } : { staffId: null, staffRole: null };
    cache.set(staffId, who);
    return who;
  };
}
