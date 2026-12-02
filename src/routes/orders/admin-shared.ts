// Shared by the staff (console) order endpoints, src/routes/orders/admin-*.ts.
import { supabaseAdmin } from "../../lib/supabase";
import { requireStaffRole } from "../../middleware/staff-roles";
import { ErrorSchema, json } from "../../openapi";

/** ops_admin (super_admin is implied by requireStaffRole). */
export const opsStaff = requireStaffRole("ops_admin");

/** 409 body when the order isn't in the status the console showed. */
export const STALE = { error: "The order changed, refresh and try again", code: "stale" } as const;

export const staffError = (description: string) => json(ErrorSchema, description);

export type StaffAction = "offer" | "offer_withdraw" | "status" | "cancel" | "compensate" | "note";

/**
 * Append to the staff timeline. The action it describes already happened, so a
 * failed log (e.g. the migration isn't applied yet) is reported, never thrown.
 * Returns whether the row was written.
 */
export async function logStaffAction(
  orderId: string,
  actorId: string,
  action: StaffAction,
  fields: { reason?: string | null; amount?: number | null; details?: Record<string, unknown> } = {}
) {
  const { error } = await supabaseAdmin.from("order_staff_actions").insert({
    order_id: orderId,
    actor_id: actorId,
    action,
    reason: fields.reason ?? null,
    amount: fields.amount ?? null,
    details: fields.details ?? {},
  });
  if (error) console.error(`[order-staff] logging ${action} on ${orderId} failed:`, error.message);
  return !error;
}
