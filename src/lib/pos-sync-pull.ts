// Blink POS offline sync — what a till copies locally. One entry per local table.
// `since` null = first pull (everything). Cost fields must be dropped for cashiers by the entry itself.
import { supabaseAdmin } from "./supabase";
import type { PosStaffRole } from "./pos-auth";

export interface PullCtx {
  storeId: string;
  since: string | null;
  staffRole: PosStaffRole | null;
}
export interface PullTable {
  /** Local table name on the till. */
  name: string;
  /** Server table whose deletes are tracked in pos_tombstones (omit for single-row tables). */
  tombstones?: string;
  load(ctx: PullCtx): Promise<Record<string, unknown>[]>;
}

export const PULL_TABLES: PullTable[] = [
  {
    name: "staff",
    tombstones: "pos_staff",
    async load({ storeId, since }) {
      let q = supabaseAdmin.from("pos_staff").select("id, name, role, is_active, updated_at").eq("store_id", storeId);
      if (since) q = q.gte("updated_at", since);
      const { data, error } = await q.order("updated_at").limit(1000);
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  },
  {
    name: "settings",
    // One row per store, always sent: it is tiny and stores.updated_at moves for unrelated reasons.
    async load({ storeId }) {
      const { data, error } = await supabaseAdmin.from("stores").select("id, name, logo, phone, pos_settings").eq("id", storeId).maybeSingle();
      if (error) throw new Error(error.message);
      return data ? [data] : [];
    },
  },
];

export async function pullChanges(ctx: PullCtx): Promise<Record<string, { rows: Record<string, unknown>[]; deleted: string[] }>> {
  const tracked = PULL_TABLES.filter((t) => t.tombstones).map((t) => t.tombstones as string);
  const [rows, tombs] = await Promise.all([
    Promise.all(PULL_TABLES.map((t) => t.load(ctx))),
    ctx.since && tracked.length
      ? supabaseAdmin
          .from("pos_tombstones")
          .select("table_name, row_id")
          .eq("store_id", ctx.storeId)
          .in("table_name", tracked)
          .gte("deleted_at", ctx.since)
          .limit(5000)
      : Promise.resolve({ data: [] as { table_name: string; row_id: string }[], error: null }),
  ]);
  if (tombs.error) throw new Error(tombs.error.message);
  const out: Record<string, { rows: Record<string, unknown>[]; deleted: string[] }> = {};
  PULL_TABLES.forEach((t, i) => {
    out[t.name] = {
      rows: rows[i],
      deleted: (tombs.data ?? []).filter((d) => d.table_name === t.tombstones).map((d) => d.row_id),
    };
  });
  return out;
}
