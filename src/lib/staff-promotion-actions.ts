// Staff promotion / coupon switches, the same writes as the dashboard's
// promotions and coupons server actions (blink-dashboard src/app/d/promotions/
// action.ts: setPromotionActive, setPromotionArchived; coupons/action.ts:
// revokeCoupon), as plain functions for the staff MCP tools. The decision
// rules are pure so they are unit-tested; neither write notifies anyone.
import { supabaseAdmin } from "./supabase";

export type PromotionAction = "pause" | "resume" | "archive" | "unarchive";

export interface PromotionState {
  is_active: boolean;
  archived_at: string | null;
}

export type PromotionTransition =
  | { ok: true; noop: boolean; columns: Record<string, unknown>; label: string }
  | { ok: false; error: string };

/** What the action does to the promotion's current state (pure). */
export function promotionTransition(p: PromotionState, action: PromotionAction, now = new Date()): PromotionTransition {
  switch (action) {
    case "pause":
      return p.is_active
        ? { ok: true, noop: false, columns: { is_active: false }, label: "pauses the promotion (customers can no longer claim it)" }
        : { ok: true, noop: true, columns: {}, label: "already paused" };
    case "resume":
      if (p.archived_at) return { ok: false, error: "The promotion is archived: unarchive it first" };
      return p.is_active
        ? { ok: true, noop: true, columns: {}, label: "already active" }
        : { ok: true, noop: false, columns: { is_active: true }, label: "resumes the promotion (live inside its date window)" };
    case "archive":
      return p.archived_at
        ? { ok: true, noop: true, columns: {}, label: "already archived" }
        : { ok: true, noop: false, columns: { archived_at: now.toISOString() }, label: "archives the promotion (hidden everywhere)" };
    case "unarchive":
      return p.archived_at
        ? { ok: true, noop: false, columns: { archived_at: null }, label: "unarchives the promotion" }
        : { ok: true, noop: true, columns: {}, label: "not archived" };
  }
}

export type CouponBlock = { ok: true; noop: boolean } | { ok: false; error: string };

/** Can staff revoke this coupon? A used coupon cannot be undone; a revoked one stays revoked. */
export function couponRevokeBlocker(c: { used_at: string | null; revoked_at: string | null }): CouponBlock {
  if (c.used_at) return { ok: false, error: "The coupon was already used: it cannot be revoked" };
  if (c.revoked_at) return { ok: true, noop: true };
  return { ok: true, noop: false };
}

const PROMOTION_COLS = "id, title, code, kind, store_id, is_active, archived_at, starts_at, ends_at, max_coupons, updated_at";

export async function loadPromotion(id: string) {
  const { data } = await supabaseAdmin.from("promotions").select(PROMOTION_COLS).eq("id", id).maybeSingle();
  return data as unknown as
    | (PromotionState & { id: string; title: string; code: string | null; kind: string; store_id: string | null })
    | null;
}

/** A code must be unique among non-archived promotions. */
async function codeTaken(code: string, exceptId: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from("promotions")
    .select("id")
    .ilike("code", code)
    .is("archived_at", null)
    .neq("id", exceptId)
    .limit(1);
  return (data ?? []).length > 0;
}

/** Throws a short message when un-archiving would collide with another live promotion's code. */
export async function assertCodeFree(p: { id: string; code: string | null }): Promise<void> {
  if (p.code && (await codeTaken(p.code, p.id))) {
    throw new Error(`Another live promotion already uses the code ${p.code}: change or archive that one first`);
  }
}

export async function applyPromotionAction(id: string, action: PromotionAction) {
  const p = await loadPromotion(id);
  if (!p) throw new Error("Promotion not found");
  const t = promotionTransition(p, action);
  if (!t.ok) throw new Error(t.error);
  if (action === "unarchive" && !t.noop) await assertCodeFree(p);
  if (t.noop) return { promotion: p, changed: false };
  const { error } = await supabaseAdmin.from("promotions").update(t.columns).eq("id", id);
  if (error) throw new Error(`Database error: ${error.message}`);
  const after = await loadPromotion(id);
  return { promotion: after, changed: true };
}

export async function loadCoupon(id: string) {
  const { data } = await supabaseAdmin
    .from("customer_coupons")
    .select("id, user_id, promotion_id, code, title, source, expires_at, used_at, revoked_at, note")
    .eq("id", id)
    .maybeSingle();
  return data as unknown as {
    id: string;
    user_id: string;
    promotion_id: string | null;
    code: string;
    title: string;
    source: string;
    expires_at: string | null;
    used_at: string | null;
    revoked_at: string | null;
    note: string | null;
  } | null;
}

export async function applyCouponRevoke(id: string, note: string, staffId: string) {
  const c = await loadCoupon(id);
  if (!c) throw new Error("Coupon not found");
  const b = couponRevokeBlocker(c);
  if (!b.ok) throw new Error(b.error);
  if (b.noop) return { coupon: c, changed: false };
  const { data: updated, error } = await supabaseAdmin
    .from("customer_coupons")
    .update({ revoked_at: new Date().toISOString(), note: note.trim(), issued_by: staffId })
    .eq("id", id)
    .is("used_at", null)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(`Database error: ${error.message}`);
  if (!updated) throw new Error("The coupon was already used: it cannot be revoked");
  return { coupon: await loadCoupon(id), changed: true };
}
