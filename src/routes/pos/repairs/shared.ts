// Shared helpers for the POS repairs routes.
import type { Context } from "hono";
import { supabaseAdmin } from "../../../lib/supabase";
import type { AuthEnv } from "../../../middleware/auth";
import { getPos } from "../../../middleware/pos-auth";

/** A business-rule failure to send as a 4xx (thrown, mapped by the router's onError). */
export class RepairError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 501 | 502 = 400,
    readonly code?: string
  ) {
    super(message);
    this.name = "RepairError";
  }
}

/** The `{staff_id, actor_user_id}` pair every function takes, plus the tenant. */
export function who(c: Context<AuthEnv>) {
  const { storeId, staff } = getPos(c);
  return { storeId, staffId: staff?.id ?? null, actorId: c.get("userId") as string };
}

/**
 * Run a `pos_*` SQL function. Business errors raised as `repair:<code>:<message>` become RepairError
 * (notfound -> 404); anything else is a server error.
 */
export async function rpc<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabaseAdmin.rpc(fn, args);
  if (error) {
    const m = /^repair:([a-z_]+):(.*)$/s.exec(error.message ?? "");
    if (m) throw new RepairError(m[2], m[1] === "notfound" ? 404 : 400, m[1]);
    // A malformed id (not a uuid) cannot match anything in this store.
    if (error.code === "22P02") throw new RepairError("Not found.", 404, "notfound");
    console.error(`[pos-repairs] ${fn}:`, error.message);
    throw new Error(error.message);
  }
  return data as T;
}

/** Throw on a PostgREST error (generic 500 via the global handler). */
export function must<T>(res: { data: T | null; error: { message: string; code?: string } | null }): T {
  if (res.error) {
    if (res.error.code === "22P02") throw new RepairError("Not found.", 404, "notfound");
    console.error("[pos-repairs] query:", res.error.message);
    throw new Error(res.error.message);
  }
  return res.data as T;
}

/** PostgREST caps a response at 1000 rows: page through a query built by `build(from, to)`. */
export async function fetchAll<T = any>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string; code?: string } | null }>
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const rows = must(await build(from, from + 999)) ?? [];
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

/**
 * Who did it, for display: the unlocked staff member's name, else the signed-in merchant's name
 * (null staff = the owner). Returns a lookup keyed by row.
 */
export async function actorNames(rows: { staff: string | null; actor: string | null }[]) {
  const staffIds = [...new Set(rows.map((r) => r.staff).filter(Boolean))] as string[];
  const actorIds = [...new Set(rows.map((r) => r.actor).filter(Boolean))] as string[];
  const [staff, users] = await Promise.all([
    staffIds.length ? supabaseAdmin.from("pos_staff").select("id, name").in("id", staffIds) : null,
    actorIds.length ? supabaseAdmin.from("users").select("id, full_name").in("id", actorIds) : null,
  ]);
  const s = new Map<string, string>((staff?.data ?? []).map((x: any) => [x.id, x.name]));
  const u = new Map<string, string>((users?.data ?? []).map((x: any) => [x.id, x.full_name]));
  return (r: { staff: string | null; actor: string | null }) =>
    (r.staff ? s.get(r.staff) : null) ?? (r.actor ? u.get(r.actor) : null) ?? null;
}

/** `YYYY-MM-DD` -> that day at 00:00 UTC (so the stored day does not shift), else null. */
export function parseDateInput(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return Number.isNaN(d.getTime()) || d.getUTCMonth() !== +m[2] - 1 ? null : d;
}
