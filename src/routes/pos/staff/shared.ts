import { afterFailure, lockRemainingSeconds, PIN_LOCK_MS, verifyPin } from "../../../lib/pin";
import { supabaseAdmin } from "../../../lib/supabase";

export const STAFF_COLUMNS = "id, name, role, is_active, created_at, updated_at";
/** With the columns of 20261214120000_pos_staff_permissions.sql (reads fall back to STAFF_COLUMNS while it is not applied). */
export const STAFF_COLUMNS_NEW = `${STAFF_COLUMNS}, title, permissions`;

export type StaffPinResult =
  | { ok: true }
  | { ok: false; reason: "invalid"; attempts_left: number }
  | { ok: false; reason: "locked"; retry_after: number };

/** Check a staff PIN with the same lockout as users.pin_* (5 wrong -> 15 min). */
export async function checkStaffPin(
  staff: { id: string; pin_hash: string; pin_failed_attempts: number; pin_locked_until: string | null },
  pin: string
): Promise<StaffPinResult> {
  const retry = lockRemainingSeconds(staff.pin_locked_until);
  if (retry > 0) return { ok: false, reason: "locked", retry_after: retry };
  if (await verifyPin(pin, staff.pin_hash)) {
    if (staff.pin_failed_attempts > 0 || staff.pin_locked_until) {
      await supabaseAdmin.from("pos_staff").update({ pin_failed_attempts: 0, pin_locked_until: null }).eq("id", staff.id);
    }
    return { ok: true };
  }
  const next = afterFailure(staff.pin_failed_attempts);
  await supabaseAdmin
    .from("pos_staff")
    .update({ pin_failed_attempts: next.pin_failed_attempts, pin_locked_until: next.pin_locked_until })
    .eq("id", staff.id);
  if (next.locked) return { ok: false, reason: "locked", retry_after: Math.ceil(PIN_LOCK_MS / 1000) };
  return { ok: false, reason: "invalid", attempts_left: 5 - next.pin_failed_attempts };
}
