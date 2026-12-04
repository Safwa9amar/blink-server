// Is a user leaving Blink — or leaving `role`? True while they have an account
// deletion request (account_deletion_requests,
// src/db/schema/account-deletion-requests.ts) for the whole account that is
// `pending` (filed, staff haven't processed it) or `completed` (staff wiped the
// account), or a still-`pending` request to remove just `role` (once staff
// remove it, the role is gone; unlocking it again starts afresh). A
// `cancelled` request doesn't count. Used to refuse store approval / resubmit
// (src/lib/store-review.ts, owner_leaving).
import type { AppRole } from "./roles";
import { supabaseAdmin } from "./supabase";

export const LEAVING_DELETION_STATUSES = ["pending", "completed"] as const;

export async function isLeavingBlink(userId: string, role: AppRole): Promise<boolean> {
  const { count, error } = await supabaseAdmin
    .from("account_deletion_requests")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .in("status", [...LEAVING_DELETION_STATUSES])
    .or(`scope.eq.account,and(role.eq.${role},status.eq.pending)`);
  // Fail closed: an unknown answer must not let a leaving owner's store go live.
  if (error) throw new Error(`[account-deletion] lookup failed: ${error.message}`);
  return (count ?? 0) > 0;
}

export interface DeletionRequestState {
  id: string;
  user_id: string;
  role: AppRole;
  scope: string;
  status: string;
}

/** Merchant stores that coming back from a cancelled request: inactive with no staff review note. */
export async function storesRestoredByCancel(userId: string): Promise<number> {
  const { count, error } = await supabaseAdmin
    .from("stores")
    .select("id", { count: "exact", head: true })
    .eq("owner_id", userId)
    .eq("status", "inactive")
    .is("review_note", null);
  if (error) throw new Error(`[account-deletion] stores lookup failed: ${error.message}`);
  return count ?? 0;
}

/**
 * Staff cancel a pending deletion request: the user keeps their account. Same
 * steps as the dashboard's "Cancel" (src/app/d/deletion-requests/action.ts):
 * the request goes `cancelled` (only while `pending`), and a merchant's stores
 * that filing hid (active -> inactive, no review note) come back. Stores staff
 * deactivated or rejected (they carry a review note) stay down.
 */
export async function cancelDeletionRequest(
  requestId: string,
  staffId: string
): Promise<{ ok: true; user_id: string; role: AppRole } | { ok: false; error: "not_pending" | "db"; message?: string }> {
  const { data: request, error } = await supabaseAdmin
    .from("account_deletion_requests")
    .update({ status: "cancelled", processed_at: new Date().toISOString(), processed_by: staffId })
    .eq("id", requestId)
    .eq("status", "pending")
    .select("user_id, role")
    .maybeSingle();
  if (error) return { ok: false, error: "db", message: error.message };
  if (!request) return { ok: false, error: "not_pending" };
  const row = request as { user_id: string; role: AppRole };
  if (row.role === "merchant") {
    const { error: storesError } = await supabaseAdmin
      .from("stores")
      .update({ status: "active" })
      .eq("owner_id", row.user_id)
      .eq("status", "inactive")
      .is("review_note", null);
    if (storesError) return { ok: false, error: "db", message: storesError.message };
  }
  return { ok: true, user_id: row.user_id, role: row.role };
}
